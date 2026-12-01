import { describe, expect, it, vi } from "vitest";
import { parseBindingsDocument } from "../src/config-bindings";
import type { RelayConfig } from "../src/config";
import { isFeishuContactLookupUrl } from "../src/feishu/contact-lookup";
import { isFeishuJoinedChatListUrl } from "../src/feishu/joined-chat-lookup";
import { parseImMessageReceiveV1 } from "../src/feishu/message-parse";
import { forbiddenRecipientFields, resolveDirectTarget, targetMatchesOpenInbound } from "../src/relay/direct-target";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { ParsedFeishuMessage } from "../src/types";

const APP = "cli_vitestnotarealapp";
const SECRET = "vitest-app-secret-value";
const TOKEN = "t-vitest-token";
const OPEN_ID = "ou_knownp2psender0001";
const CHAT_ID = "oc_knownp2pchat000001";
const GROUP_ID = "oc_knowngroupchat0001";
const ALLOW_OPEN_ID = "ou_allowlisteduser001";
const CONTACT_OPEN_ID = "ou_contactuser0000001";
const CONTACT_OPEN_ID_B = "ou_contactuser0000002";
const CONTACT_DEPT_ID = "od_deptlevelone00001";
const JOINED_GROUP_ID = "oc_joinedgroupchat0001";
const JOINED_GROUP_ID_B = "oc_joinedgroupchat0002";
const IMAGE_URL = "https://images.example/pic.png";
const IMAGE_KEY = "img_v3_abcdefghijklmnopqrst";
const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44,
  0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x00, 0x03, 0x00, 0x01, 0x00, 0x05, 0xfe, 0xd4, 0xef, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function binding(overrides?: Partial<RelayConfig["bindings"][number]>) {
  return {
    bindingId: "pilot-jiang-sicheng",
    feishuAppId: APP,
    feishuAppSecret: SECRET,
    feishuDomain: "https://open.feishu.cn",
    ...overrides,
  };
}

function liveConfig(overrides?: Partial<RelayConfig>): RelayConfig {
  return {
    masterDryRun: false,
    grokDispatchLive: false,
    feishuEgressLive: true,
    mcpHttpBearer: "test-mcp-bearer-secret-32chars",
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 60_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: 4_102_444_800_000,
    bindings: [binding()],
    ...overrides,
  };
}

function parsedP2p(overrides?: Partial<ParsedFeishuMessage>): ParsedFeishuMessage {
  return {
    messageId: "om_inboundp2p0000001",
    chatId: CHAT_ID,
    chatKind: "p2p",
    senderOpenId: OPEN_ID,
    senderName: "试点用户",
    text: "hello",
    mentionedBot: false,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

type ContactFixture = {
  scopesStatus?: number;
  scopes?: unknown;
  children?: (url: string) => unknown;
  findByDepartment?: (departmentId: string) => unknown;
  getUser?: (openId: string) => unknown;
};

type JoinedChatFixture = {
  status?: number;
  body?: unknown;
  items?: Array<{
    chat_id: string;
    name?: string;
    i18n_names?: Record<string, string>;
    chat_status?: string;
    chat_mode?: string;
  }>;
};

function feishuFetch(opts?: {
  calls?: Array<{ url: string; body: string }>;
  chatId?: string;
  contact?: ContactFixture;
  joinedChats?: JoinedChatFixture;
}) {
  const calls = opts?.calls ?? [];
  const contact = opts?.contact ?? {};
  const joinedChats = opts?.joinedChats ?? {};
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = String(init?.body ?? "");
    calls.push({ url, body });
    if (url.includes("/tenant_access_token/internal")) {
      return jsonResponse({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
    }
    if (url.includes("/open-apis/search/v1/user")) {
      throw new Error(`official user search is forbidden: ${url}`);
    }
    if (isFeishuJoinedChatListUrl(url)) {
      if (joinedChats.status) {
        return jsonResponse(joinedChats.body ?? { code: 99991663, msg: "forbidden" }, joinedChats.status);
      }
      if (joinedChats.body) return jsonResponse(joinedChats.body);
      return jsonResponse({ code: 0, data: { items: joinedChats.items ?? [], has_more: false } });
    }
    if (url.includes("/open-apis/contact/v3/scopes")) {
      if (contact.scopesStatus) return jsonResponse(contact.scopes ?? { code: 99991663, msg: "forbidden" }, contact.scopesStatus);
      return jsonResponse(contact.scopes ?? { code: 0, data: { user_ids: [], department_ids: [] } });
    }
    if (url.includes("/open-apis/contact/v3/users/find_by_department")) {
      const departmentId = new URL(url).searchParams.get("department_id") ?? "";
      return jsonResponse(contact.findByDepartment?.(departmentId) ?? { code: 0, data: { items: [] } });
    }
    if (/\/open-apis\/contact\/v3\/departments\/[^/]+\/children/.test(url)) {
      return jsonResponse(contact.children?.(url) ?? { code: 0, data: { items: [] } });
    }
    if (/\/open-apis\/contact\/v3\/users\//.test(url)) {
      const openId = decodeURIComponent(url.split("/open-apis/contact/v3/users/")[1]?.split("?")[0] ?? "");
      return jsonResponse(contact.getUser?.(openId) ?? { code: 0, data: { user: { open_id: openId } } });
    }
    if (url.includes("/open-apis/im/v1/images")) {
      return jsonResponse({ code: 0, data: { image_key: IMAGE_KEY } });
    }
    if (url.includes("/open-apis/im/v1/messages")) {
      return jsonResponse({
        code: 0,
        data: { message_id: "om_directsent0000001", chat_id: opts?.chatId ?? CHAT_ID },
      });
    }
    throw new Error(`unexpected url ${url}`);
  });
  return { fetchImpl, calls };
}

function messageApiCalls(calls: Array<{ url: string; body: string }>) {
  return calls.filter((call) => /\/open-apis\/im\/v1\/messages\?receive_id_type=/.test(call.url));
}

function contactApiCalls(calls: Array<{ url: string; body: string }>) {
  return calls.filter((call) => isFeishuContactLookupUrl(call.url));
}

function joinedChatApiCalls(calls: Array<{ url: string; body: string }>) {
  return calls.filter((call) => isFeishuJoinedChatListUrl(call.url));
}

function joinedChatFixture(
  items: Array<{
    chat_id: string;
    name?: string;
    i18n_names?: Record<string, string>;
    chat_status?: string;
  }>
): JoinedChatFixture {
  return { items };
}

function uniqueContactFixture(users: Array<{ openId: string; name?: string; enName?: string }>): ContactFixture {
  return {
    scopes: { code: 0, data: { user_ids: [], department_ids: [CONTACT_DEPT_ID] } },
    findByDepartment: (departmentId: string) => {
      if (departmentId !== CONTACT_DEPT_ID) return { code: 0, data: { items: [] } };
      return {
        code: 0,
        data: {
          items: users.map((user) => ({
            open_id: user.openId,
            name: user.name,
            en_name: user.enName,
          })),
        },
      };
    },
  };
}

async function rememberThenClose(orch: RelayOrchestrator, store: MemoryRelayStore, now: number, message: ParsedFeishuMessage) {
  const result = await orch.handleFeishuMessage(APP, message);
  expect(result.action).toBe("dispatched");
  expect(result.relayCapability).toBeTruthy();
  await store.markReplyCompleted(result.relayCapability!, now);
  return result;
}

describe("direct target resolution", () => {
  it("normalizes case and spaces, rejects raw ids, and fail-closes on ambiguity", () => {
    const known = [
      {
        bindingId: "pilot-jiang-sicheng",
        kind: "p2p" as const,
        receiveId: OPEN_ID,
        receiveIdType: "open_id" as const,
        displayName: "Alice  Smith",
        chatId: CHAT_ID,
        updatedAtMs: 1,
      },
    ];
    const allowlist = [
      { alias: "同事甲", kind: "p2p" as const, receiveIdType: "open_id" as const, receiveId: ALLOW_OPEN_ID },
      { alias: "Alice Smith", kind: "p2p" as const, receiveIdType: "open_id" as const, receiveId: "ou_differentuser0001" },
    ];
    const unique = resolveDirectTarget({ target: "  alice   smith ", known, allowlist: [] });
    expect(unique).toMatchObject({ ok: true, target: { receiveId: OPEN_ID, receiveIdType: "open_id" } });
    expect(resolveDirectTarget({ target: OPEN_ID, known, allowlist: [] }).error).toBe("target_invalid");
    expect(resolveDirectTarget({ target: "爱丽丝", known, allowlist: [] }).error).toBe("target_not_found");
    expect(resolveDirectTarget({ target: "Alice Smith", known, allowlist }).error).toBe("target_ambiguous");
    expect(resolveDirectTarget({ known, allowlist }).error).toBe("target_required");
    expect(forbiddenRecipientFields({ text: "hi", chat_id: GROUP_ID, idempotency_key: "k" })).toEqual(["chat_id"]);
  });

  it("treats the same chat_id or p2p counterpart as the current inbound conversation", () => {
    const p2pOpen = [{ chatId: CHAT_ID, chatKind: "p2p" as const, senderOpenId: OPEN_ID }];
    const groupOpen = [{ chatId: GROUP_ID, chatKind: "group" as const, senderOpenId: OPEN_ID }];
    expect(
      targetMatchesOpenInbound({ kind: "p2p", receiveIdType: "open_id", receiveId: OPEN_ID }, p2pOpen)
    ).toBe(true);
    expect(
      targetMatchesOpenInbound({ kind: "p2p", receiveIdType: "open_id", receiveId: OPEN_ID, chatId: CHAT_ID }, p2pOpen)
    ).toBe(true);
    expect(
      targetMatchesOpenInbound({ kind: "group", receiveIdType: "chat_id", receiveId: GROUP_ID, chatId: GROUP_ID }, groupOpen)
    ).toBe(true);
    expect(
      targetMatchesOpenInbound({ kind: "group", receiveIdType: "chat_id", receiveId: GROUP_ID, chatId: GROUP_ID }, p2pOpen)
    ).toBe(false);
    expect(
      targetMatchesOpenInbound({ kind: "p2p", receiveIdType: "open_id", receiveId: ALLOW_OPEN_ID }, p2pOpen)
    ).toBe(false);
    expect(
      targetMatchesOpenInbound({ kind: "p2p", receiveIdType: "open_id", receiveId: OPEN_ID }, groupOpen)
    ).toBe(false);
  });
});

describe("bindings direct allowlist", () => {
  it("resolves aliases from env names and rejects literal recipient ids", () => {
    const parsed = parseBindingsDocument(
      JSON.stringify({
        bindings: [
          {
            binding_id: "pilot-jiang-sicheng",
            feishu_app_id: APP,
            feishu_domain: "https://open.feishu.cn",
            secret_env: { app_secret: "VITEST_APP_SECRET" },
            direct_allowlist: [{ alias: "同事甲", kind: "p2p", open_id_env: "VITEST_DIRECT_P2P_OPEN_ID" }],
          },
        ],
      }),
      { VITEST_APP_SECRET: SECRET, VITEST_DIRECT_P2P_OPEN_ID: ALLOW_OPEN_ID }
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.bindings[0]?.directAllowlist).toEqual([
        { alias: "同事甲", kind: "p2p", receiveIdType: "open_id", receiveId: ALLOW_OPEN_ID },
      ]);
    }

    const pasted = parseBindingsDocument(
      JSON.stringify({
        bindings: [
          {
            binding_id: "pilot-jiang-sicheng",
            feishu_app_id: APP,
            feishu_domain: "https://open.feishu.cn",
            secret_env: { app_secret: "VITEST_APP_SECRET" },
            direct_allowlist: [{ alias: "同事甲", kind: "p2p", open_id: ALLOW_OPEN_ID }],
          },
        ],
      }),
      { VITEST_APP_SECRET: SECRET }
    );
    expect(pasted).toEqual({ ok: false, error: "bindings_direct_id_forbidden" });
  });
});

describe("inbound known targets", () => {
  it("stores p2p and group display names from inbound and keeps them after the capability expires", async () => {
    const store = new MemoryRelayStore();
    let now = 5_000;
    const orch = new RelayOrchestrator({
      config: liveConfig({ capabilityTtlMs: 1_000 }),
      store,
      fetchImpl: vi.fn(async () => jsonResponse({})),
      now: () => now,
    });
    await orch.handleFeishuMessage(APP, parsedP2p());
    await orch.handleFeishuMessage(
      APP,
      {
        messageId: "om_inboundgroup000001",
        chatId: GROUP_ID,
        chatKind: "group",
        senderOpenId: "ou_groupmember0000001",
        chatName: "项目群",
        text: "@bot 进度",
        mentionedBot: true,
      }
    );
    now = 20_000;
    const known = await store.listKnownDirectTargets("pilot-jiang-sicheng");
    expect(known).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "p2p", receiveId: OPEN_ID, displayName: "试点用户", chatId: CHAT_ID }),
        expect.objectContaining({ kind: "group", receiveId: GROUP_ID, displayName: "项目群", receiveIdType: "chat_id" }),
      ])
    );
    expect(await store.hasOpenInboundCapability("pilot-jiang-sicheng", now)).toBe(false);
  });

  it("reads optional sender and chat names from the inbound event and ignores id-shaped values", () => {
    const parsed = parseImMessageReceiveV1(
      {
        message: {
          message_id: "om_namedevent0000001",
          chat_id: CHAT_ID,
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "hi" }),
          name: "ou_shouldnotbecomename",
        },
        sender: { sender_id: { open_id: OPEN_ID }, name: "  试点用户  " },
      },
      "ou_botopen00000000001"
    );
    expect(parsed).toMatchObject({ ok: true, message: { senderName: "试点用户", senderOpenId: OPEN_ID } });
    if (parsed.ok) expect(parsed.message.chatName).toBeUndefined();
  });
});

describe("feishu_send_direct", () => {
  it("omits target and sends to the only known p2p via the messages API, not reply", async () => {
    const { fetchImpl, calls } = feishuFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    await rememberThenClose(orch, store, 5_000, parsedP2p());
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "主动问好", idempotencyKey: "idemp-unique-p2p" });
    expect(result).toMatchObject({ ok: true, dryRun: false });
    const sent = messageApiCalls(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id");
    expect(sent[0]?.url).not.toContain("/reply");
    const body = JSON.parse(sent[0]!.body) as { receive_id: string; msg_type: string; content: string; uuid: string };
    expect(body.receive_id).toBe(OPEN_ID);
    expect(body.msg_type).toBe("text");
    expect(JSON.parse(body.content)).toEqual({ text: "主动问好" });
    expect(body.uuid).toHaveLength(50);
    expect(contactApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
  });

  it("fail-closes when multiple sendable targets exist and target is omitted", async () => {
    const { fetchImpl, calls } = feishuFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({
      config: liveConfig({
        bindings: [
          binding({
            directAllowlist: [
              { alias: "同事甲", kind: "p2p", receiveIdType: "open_id", receiveId: ALLOW_OPEN_ID },
            ],
          }),
        ],
      }),
      store,
      fetchImpl,
      now: () => 5_000,
    });
    await rememberThenClose(orch, store, 5_000, parsedP2p());
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "hi", idempotencyKey: "idemp-many-targets" });
    expect(result).toEqual({ ok: false, error: "target_required" });
    expect(messageApiCalls(calls)).toHaveLength(0);
    expect(contactApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
  });

  it("sends to a uniquely named known group with chat_id", async () => {
    const { fetchImpl, calls } = feishuFetch({ chatId: GROUP_ID });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    await rememberThenClose(orch, store, 5_000, {
      messageId: "om_inboundgroup000002",
      chatId: GROUP_ID,
      chatKind: "group",
      senderOpenId: "ou_groupmember0000001",
      chatName: "项目群",
      text: "@bot 同步",
      mentionedBot: true,
    });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "群提醒",
      idempotencyKey: "idemp-group-unique",
      target: "项目群",
    });
    expect(result).toMatchObject({ ok: true, dryRun: false });
    const sent = messageApiCalls(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id");
    expect(JSON.parse(sent[0]!.body)).toMatchObject({ receive_id: GROUP_ID, msg_type: "text" });
    const contact = contactApiCalls(calls);
    expect(contact.every((call) => call.url.includes("/contact/v3/users/ou_groupmember0000001"))).toBe(true);
    expect(contact.some((call) => call.url.includes("/scopes") || call.url.includes("find_by_department"))).toBe(false);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
  });

  it("sends to a uniquely aliased allowlist person who has never inbound", async () => {
    const { fetchImpl, calls } = feishuFetch({ chatId: "oc_allowlistp2pchat001" });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({
      config: liveConfig({
        bindings: [
          binding({
            directAllowlist: [
              { alias: "同事甲", kind: "p2p", receiveIdType: "open_id", receiveId: ALLOW_OPEN_ID },
            ],
          }),
        ],
      }),
      store,
      fetchImpl,
      now: () => 5_000,
    });
    expect(await store.listKnownDirectTargets("pilot-jiang-sicheng")).toEqual([]);
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "首条主动消息",
      idempotencyKey: "idemp-allowlist-p2p",
      target: "同事甲",
    });
    expect(result).toMatchObject({ ok: true, dryRun: false });
    const sent = messageApiCalls(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toContain("receive_id_type=open_id");
    expect(JSON.parse(sent[0]!.body).receive_id).toBe(ALLOW_OPEN_ID);
    expect(contactApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
  });

  it("fail-closes fuzzy, ambiguous, and unknown targets without sending", async () => {
    const { fetchImpl, calls } = feishuFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({
      config: liveConfig({
        bindings: [
          binding({
            directAllowlist: [
              { alias: "Alice Smith", kind: "p2p", receiveIdType: "open_id", receiveId: "ou_differentuser0001" },
            ],
          }),
        ],
      }),
      store,
      fetchImpl,
      now: () => 5_000,
    });
    await rememberThenClose(orch, store, 5_000, parsedP2p({ senderName: "Alice Smith" }));
    const fuzzy = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "x", idempotencyKey: "k-fuzzy", target: "Alice" });
    const unknown = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "x", idempotencyKey: "k-unknown", target: "陌生人" });
    const ambiguous = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "x", idempotencyKey: "k-ambig", target: "Alice Smith" });
    const rawId = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "x", idempotencyKey: "k-raw", target: OPEN_ID });
    expect(fuzzy.error).toBe("target_not_found");
    expect(unknown.error).toBe("target_not_found");
    expect(ambiguous.error).toBe("target_ambiguous");
    expect(rawId.error).toBe("target_invalid");
    expect(messageApiCalls(calls)).toHaveLength(0);
    expect(calls.some((call) => call.url.includes("/open-apis/search/v1/user"))).toBe(false);
  });

  it("ignores or rejects caller-supplied recipient id fields and never uses them as the recipient", async () => {
    expect(forbiddenRecipientFields({ text: "hi", idempotency_key: "k", open_id: ALLOW_OPEN_ID, chat_id: GROUP_ID })).toEqual([
      "chat_id",
      "open_id",
    ]);
    const { fetchImpl, calls } = feishuFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    await rememberThenClose(orch, store, 5_000, parsedP2p());
    const asTarget = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "nope",
      idempotencyKey: "k-id-as-target",
      target: ALLOW_OPEN_ID,
    });
    expect(asTarget.error).toBe("target_invalid");
    expect(messageApiCalls(calls)).toHaveLength(0);
    expect(contactApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
  });

  it("does not consume a later reply capability, and rejects direct while a reply capability is still open", async () => {
    const { fetchImpl, calls } = feishuFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    await rememberThenClose(orch, store, 5_000, parsedP2p());
    const firstDirect = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "先主动", idempotencyKey: "k-before-reply" });
    expect(firstDirect.ok).toBe(true);

    const inbound = await orch.handleFeishuMessage(APP, parsedP2p({ messageId: "om_inboundp2p0000002", text: "第二轮" }));
    expect(inbound.relayCapability).toBeTruthy();
    const blocked = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "不该再发", idempotencyKey: "k-during-reply" });
    expect(blocked).toEqual({ ok: false, error: "use_feishu_send_reply" });

    const reply = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "正式回复" });
    expect(reply).toMatchObject({ ok: true, dryRun: false });
    const after = await store.getContext(inbound.relayCapability!, 5_000);
    expect(after?.replyCompleted).toBe(true);

    const directCalls = messageApiCalls(calls);
    const replyCalls = calls.filter((call) => call.url.includes("/open-apis/im/v1/messages/") && call.url.endsWith("/reply"));
    expect(directCalls).toHaveLength(1);
    expect(replyCalls).toHaveLength(1);
  });

  it("does not send twice for the same idempotency_key", async () => {
    const { fetchImpl, calls } = feishuFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    await rememberThenClose(orch, store, 5_000, parsedP2p());
    const first = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "只发一次", idempotencyKey: "same-key" });
    const second = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "只发一次", idempotencyKey: "same-key" });
    expect(first).toMatchObject({ ok: true, dryRun: false });
    expect(second).toMatchObject({ ok: true, duplicate: true });
    expect(messageApiCalls(calls)).toHaveLength(1);
  });

  it("reuses markdown and image composition on the messages API", async () => {
    const { fetchImpl, calls } = feishuFetch();
    const download = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === IMAGE_URL) return new Response(PNG, { headers: { "content-type": "image/png" } });
      return fetchImpl(input, init);
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl: download, now: () => 5_000 });
    await rememberThenClose(orch, store, 5_000, parsedP2p());
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: `## 标题\n\n![说明](${IMAGE_URL})`,
      idempotencyKey: "k-md-image",
    });
    expect(result).toMatchObject({ ok: true, dryRun: false });
    const create = messageApiCalls(calls)[0];
    expect(create?.url).toContain("/open-apis/im/v1/messages?receive_id_type=open_id");
    const parsed = JSON.parse(create!.body) as { msg_type: string; content: string };
    expect(parsed.msg_type).toBe("post");
    expect(parsed.content).toContain(IMAGE_KEY);
    expect(parsed.content).toContain("标题");
    expect(create?.url).not.toContain("/reply");
  });

  it("enforces the per-binding hourly cap", async () => {
    const { fetchImpl, calls } = feishuFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({
      config: liveConfig({ directHourlyLimit: 2 }),
      store,
      fetchImpl,
      now: () => 5_000,
    });
    await rememberThenClose(orch, store, 5_000, parsedP2p());
    expect((await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "one", idempotencyKey: "rate-1" })).ok).toBe(true);
    expect((await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "two", idempotencyKey: "rate-2" })).ok).toBe(true);
    const third = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "three", idempotencyKey: "rate-3" });
    expect(third).toEqual({ ok: false, error: "direct_rate_limited" });
    expect(messageApiCalls(calls)).toHaveLength(2);
  });

  it("enforces the same-recipient 5 QPS window", async () => {
    const { fetchImpl, calls } = feishuFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({
      config: liveConfig({ directHourlyLimit: 20 }),
      store,
      fetchImpl,
      now: () => 5_000,
    });
    await rememberThenClose(orch, store, 5_000, parsedP2p());
    for (let i = 1; i <= 5; i += 1) {
      expect((await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: `qps-${i}`, idempotencyKey: `qps-${i}` })).ok).toBe(true);
    }
    const sixth = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "qps-6", idempotencyKey: "qps-6" });
    expect(sixth).toEqual({ ok: false, error: "feishu_rate_limited" });
    expect(messageApiCalls(calls)).toHaveLength(5);
  });
});

describe("feishu_send_direct contact lookup", () => {
  it("does not query contacts when known sessions uniquely match the target", async () => {
    const { fetchImpl, calls } = feishuFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    await rememberThenClose(orch, store, 5_000, parsedP2p());
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "已认识的人",
      idempotencyKey: "k-known-unique-no-contact",
      target: "试点用户",
    });
    expect(result).toMatchObject({ ok: true, dryRun: false });
    expect(messageApiCalls(calls)).toHaveLength(1);
    expect(contactApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
  });

  it("does not query contacts and fail-closes when known or allowlist names are ambiguous", async () => {
    const { fetchImpl, calls } = feishuFetch({
      contact: uniqueContactFixture([{ openId: CONTACT_OPEN_ID, name: "Alice Smith" }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({
      config: liveConfig({
        bindings: [
          binding({
            directAllowlist: [
              { alias: "Alice Smith", kind: "p2p", receiveIdType: "open_id", receiveId: "ou_differentuser0001" },
            ],
          }),
        ],
      }),
      store,
      fetchImpl,
      now: () => 5_000,
    });
    await rememberThenClose(orch, store, 5_000, parsedP2p({ senderName: "Alice Smith" }));
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "不该再挑一个",
      idempotencyKey: "k-ambiguous-no-contact",
      target: "Alice Smith",
    });
    expect(result).toEqual({ ok: false, error: "target_ambiguous" });
    expect(messageApiCalls(calls)).toHaveLength(0);
    expect(contactApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
  });

  it("does not query contacts when target is omitted", async () => {
    const { fetchImpl, calls } = feishuFetch({
      contact: uniqueContactFixture([{ openId: CONTACT_OPEN_ID, name: "通讯录里的人" }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const none = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "没有目标", idempotencyKey: "k-omit-none" });
    expect(none).toEqual({ ok: false, error: "target_required" });
    expect(contactApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);

    await rememberThenClose(orch, store, 5_000, parsedP2p());
    const unique = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "唯一已知", idempotencyKey: "k-omit-unique" });
    expect(unique).toMatchObject({ ok: true, dryRun: false });
    expect(contactApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
  });

  it("sends to a uniquely matched contact name via messages and open_id after known/allowlist miss", async () => {
    const { fetchImpl, calls } = feishuFetch({
      chatId: "oc_contactp2pchat00001",
      contact: uniqueContactFixture([{ openId: CONTACT_OPEN_ID, name: "  张  三  " }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "给未聊过的人",
      idempotencyKey: "k-contact-name",
      target: "张 三",
    });
    expect(result).toMatchObject({ ok: true, dryRun: false });
    const sent = messageApiCalls(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id");
    expect(JSON.parse(sent[0]!.body)).toMatchObject({ receive_id: CONTACT_OPEN_ID, msg_type: "text" });
    expect(contactApiCalls(calls).some((call) => call.url.includes("/open-apis/contact/v3/scopes"))).toBe(true);
    expect(calls.some((call) => call.url.includes("/open-apis/search/v1/user"))).toBe(false);
    const known = await store.listKnownDirectTargets("pilot-jiang-sicheng");
    expect(known).toEqual(
      expect.arrayContaining([expect.objectContaining({ receiveId: CONTACT_OPEN_ID, displayName: "张 三" })])
    );
  });

  it("sends when the unique contact hit is en_name rather than name", async () => {
    const { fetchImpl, calls } = feishuFetch({
      chatId: "oc_contactp2pchat00002",
      contact: uniqueContactFixture([{ openId: CONTACT_OPEN_ID, name: "李四", enName: "Si Li" }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "英文名",
      idempotencyKey: "k-contact-en-name",
      target: "si li",
    });
    expect(result).toMatchObject({ ok: true, dryRun: false });
    const sent = messageApiCalls(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toContain("receive_id_type=open_id");
    expect(JSON.parse(sent[0]!.body).receive_id).toBe(CONTACT_OPEN_ID);
  });

  it("resolves a unique name from users listed directly on the contact scope", async () => {
    const { fetchImpl, calls } = feishuFetch({
      chatId: "oc_contactp2pchat00003",
      contact: {
        scopes: { code: 0, data: { user_ids: [CONTACT_OPEN_ID], department_ids: [] } },
        getUser: (openId) => ({
          code: 0,
          data: { user: { open_id: openId, name: "王五", en_name: "Wu Wang" } },
        }),
      },
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "范围直属用户",
      idempotencyKey: "k-contact-scope-user",
      target: "王五",
    });
    expect(result).toMatchObject({ ok: true, dryRun: false });
    expect(JSON.parse(messageApiCalls(calls)[0]!.body).receive_id).toBe(CONTACT_OPEN_ID);
    expect(calls.some((call) => call.url.includes(`/open-apis/contact/v3/users/${CONTACT_OPEN_ID}`))).toBe(true);
  });

  it("fail-closes with target_not_found when the directory has no unique name match", async () => {
    const { fetchImpl, calls } = feishuFetch({
      contact: uniqueContactFixture([{ openId: CONTACT_OPEN_ID, name: "张三" }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "没有这个人",
      idempotencyKey: "k-contact-none",
      target: "陌生人",
    });
    expect(result).toEqual({ ok: false, error: "target_not_found" });
    expect(messageApiCalls(calls)).toHaveLength(0);
    expect(contactApiCalls(calls).length).toBeGreaterThan(0);
  });

  it("fail-closes with target_ambiguous when two directory users share the name", async () => {
    const { fetchImpl, calls } = feishuFetch({
      contact: uniqueContactFixture([
        { openId: CONTACT_OPEN_ID, name: "张三" },
        { openId: CONTACT_OPEN_ID_B, name: "张三", enName: "Other" },
      ]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "两个同名",
      idempotencyKey: "k-contact-ambiguous",
      target: "张三",
    });
    expect(result).toEqual({ ok: false, error: "target_ambiguous" });
    expect(messageApiCalls(calls)).toHaveLength(0);
  });

  it("returns feishu_contact_permission and does not send when contact scopes are forbidden", async () => {
    const { fetchImpl, calls } = feishuFetch({
      contact: { scopesStatus: 403, scopes: { code: 99991663, msg: "forbidden" } },
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "没权限",
      idempotencyKey: "k-contact-permission",
      target: "张三",
    });
    expect(result).toEqual({ ok: false, error: "feishu_contact_permission" });
    expect(messageApiCalls(calls)).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(calls.some((call) => call.url.includes("/open-apis/im/v1/messages"))).toBe(false);
  });

  it("still rejects caller-supplied recipient ids and does not use contacts to honor them", async () => {
    const { fetchImpl, calls } = feishuFetch({
      contact: uniqueContactFixture([{ openId: CONTACT_OPEN_ID, name: "张三" }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const asTarget = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "不要用 ID",
      idempotencyKey: "k-id-still-rejected",
      target: CONTACT_OPEN_ID,
    });
    expect(asTarget).toEqual({ ok: false, error: "target_invalid" });
    expect(messageApiCalls(calls)).toHaveLength(0);
    expect(contactApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
  });
});

describe("feishu_send_direct joined chat lookup", () => {
  it("does not list joined chats when known sessions uniquely match the target", async () => {
    const { fetchImpl, calls } = feishuFetch({
      joinedChats: joinedChatFixture([{ chat_id: JOINED_GROUP_ID, name: "试点用户" }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    await rememberThenClose(orch, store, 5_000, parsedP2p());
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "已认识的人",
      idempotencyKey: "k-known-unique-no-chats",
      target: "试点用户",
    });
    expect(result).toMatchObject({ ok: true, dryRun: false });
    expect(messageApiCalls(calls)).toHaveLength(1);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
    expect(contactApiCalls(calls)).toHaveLength(0);
  });

  it("does not list joined chats when known or allowlist names are ambiguous", async () => {
    const { fetchImpl, calls } = feishuFetch({
      joinedChats: joinedChatFixture([{ chat_id: JOINED_GROUP_ID, name: "Alice Smith" }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({
      config: liveConfig({
        bindings: [
          binding({
            directAllowlist: [
              { alias: "Alice Smith", kind: "p2p", receiveIdType: "open_id", receiveId: "ou_differentuser0001" },
            ],
          }),
        ],
      }),
      store,
      fetchImpl,
      now: () => 5_000,
    });
    await rememberThenClose(orch, store, 5_000, parsedP2p({ senderName: "Alice Smith" }));
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "不该再挑群",
      idempotencyKey: "k-ambiguous-no-chats",
      target: "Alice Smith",
    });
    expect(result).toEqual({ ok: false, error: "target_ambiguous" });
    expect(messageApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
    expect(contactApiCalls(calls)).toHaveLength(0);
  });

  it("does not list joined chats when target is omitted", async () => {
    const { fetchImpl, calls } = feishuFetch({
      joinedChats: joinedChatFixture([{ chat_id: JOINED_GROUP_ID, name: "从未被艾特的群" }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const none = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "没有目标", idempotencyKey: "k-omit-no-chats" });
    expect(none).toEqual({ ok: false, error: "target_required" });
    expect(joinedChatApiCalls(calls)).toHaveLength(0);

    await rememberThenClose(orch, store, 5_000, parsedP2p());
    const unique = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "唯一已知", idempotencyKey: "k-omit-unique-no-chats" });
    expect(unique).toMatchObject({ ok: true, dryRun: false });
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
  });

  it("sends to a uniquely named joined group via chat_id after known/allowlist miss", async () => {
    const { fetchImpl, calls } = feishuFetch({
      chatId: JOINED_GROUP_ID,
      joinedChats: joinedChatFixture([{ chat_id: JOINED_GROUP_ID, name: "  从未被艾特的群  " }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "给已在但未艾特的群",
      idempotencyKey: "k-joined-chat-name",
      target: "从未被艾特的群",
    });
    expect(result).toMatchObject({ ok: true, dryRun: false });
    const sent = messageApiCalls(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id");
    expect(JSON.parse(sent[0]!.body)).toMatchObject({ receive_id: JOINED_GROUP_ID, msg_type: "text" });
    expect(joinedChatApiCalls(calls).length).toBeGreaterThan(0);
    expect(calls.some((call) => call.url.includes("/open-apis/search/v1/user"))).toBe(false);
    const known = await store.listKnownDirectTargets("pilot-jiang-sicheng");
    expect(known).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "group",
          receiveId: JOINED_GROUP_ID,
          receiveIdType: "chat_id",
          displayName: "从未被艾特的群",
        }),
      ])
    );
  });

  it("sends when the unique joined-chat hit is a returned i18n name and contacts miss", async () => {
    const { fetchImpl, calls } = feishuFetch({
      chatId: JOINED_GROUP_ID,
      joinedChats: joinedChatFixture([
        { chat_id: JOINED_GROUP_ID, name: "中文群名", i18n_names: { en_us: "Pilot Chat" } },
      ]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "用返回的英文群名",
      idempotencyKey: "k-joined-i18n",
      target: "pilot chat",
    });
    expect(result).toMatchObject({ ok: true, dryRun: false });
    expect(messageApiCalls(calls)).toHaveLength(1);
    expect(JSON.parse(messageApiCalls(calls)[0]!.body).receive_id).toBe(JOINED_GROUP_ID);
  });

  it("returns target_not_found when no joined chat or contact matches the name", async () => {
    const { fetchImpl, calls } = feishuFetch({
      contact: uniqueContactFixture([{ openId: CONTACT_OPEN_ID, name: "张三" }]),
      joinedChats: joinedChatFixture([{ chat_id: JOINED_GROUP_ID, name: "项目群" }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "都不叫这个",
      idempotencyKey: "k-joined-none",
      target: "陌生人",
    });
    expect(result).toEqual({ ok: false, error: "target_not_found" });
    expect(messageApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls).length).toBeGreaterThan(0);
    expect(contactApiCalls(calls).length).toBeGreaterThan(0);
  });

  it("fail-closes with target_ambiguous when two joined groups share the name", async () => {
    const { fetchImpl, calls } = feishuFetch({
      joinedChats: joinedChatFixture([
        { chat_id: JOINED_GROUP_ID, name: "同名群" },
        { chat_id: JOINED_GROUP_ID_B, name: "同名群" },
      ]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "两个同名群",
      idempotencyKey: "k-joined-ambiguous",
      target: "同名群",
    });
    expect(result).toEqual({ ok: false, error: "target_ambiguous" });
    expect(messageApiCalls(calls)).toHaveLength(0);
  });

  it("fail-closes with target_ambiguous when one joined group and one contact share the name", async () => {
    const { fetchImpl, calls } = feishuFetch({
      contact: uniqueContactFixture([{ openId: CONTACT_OPEN_ID, name: "同名目标" }]),
      joinedChats: joinedChatFixture([{ chat_id: JOINED_GROUP_ID, name: "同名目标" }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "人与群同名",
      idempotencyKey: "k-person-and-group",
      target: "同名目标",
    });
    expect(result).toEqual({ ok: false, error: "target_ambiguous" });
    expect(messageApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls).length).toBeGreaterThan(0);
    expect(contactApiCalls(calls).length).toBeGreaterThan(0);
  });

  it("sends to the unique joined group when contacts have no match", async () => {
    const { fetchImpl, calls } = feishuFetch({
      chatId: JOINED_GROUP_ID,
      contact: uniqueContactFixture([{ openId: CONTACT_OPEN_ID, name: "张三" }]),
      joinedChats: joinedChatFixture([{ chat_id: JOINED_GROUP_ID, name: "从未被艾特的群" }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "只命中群",
      idempotencyKey: "k-group-only",
      target: "从未被艾特的群",
    });
    expect(result).toMatchObject({ ok: true, dryRun: false });
    const sent = messageApiCalls(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toContain("receive_id_type=chat_id");
    expect(JSON.parse(sent[0]!.body).receive_id).toBe(JOINED_GROUP_ID);
  });

  it("returns feishu_chat_list_permission and does not send when listing chats is forbidden and contacts miss", async () => {
    const { fetchImpl, calls } = feishuFetch({
      joinedChats: { status: 403, body: { code: 99991663, msg: "forbidden" } },
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "没群列表权限",
      idempotencyKey: "k-chat-list-permission",
      target: "从未被艾特的群",
    });
    expect(result).toEqual({ ok: false, error: "feishu_chat_list_permission" });
    expect(messageApiCalls(calls)).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(JOINED_GROUP_ID);
  });

  it("still sends a unique contact person if the joined-chat list is forbidden", async () => {
    const { fetchImpl, calls } = feishuFetch({
      chatId: "oc_contactp2pchat00001",
      contact: uniqueContactFixture([{ openId: CONTACT_OPEN_ID, name: "张三" }]),
      joinedChats: { status: 403, body: { code: 99991663, msg: "forbidden" } },
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "通讯录仍可用",
      idempotencyKey: "k-contact-despite-chat-perm",
      target: "张三",
    });
    expect(result).toMatchObject({ ok: true, dryRun: false });
    expect(JSON.parse(messageApiCalls(calls)[0]!.body).receive_id).toBe(CONTACT_OPEN_ID);
    expect(messageApiCalls(calls)[0]?.url).toContain("receive_id_type=open_id");
  });

  it("still rejects caller-supplied chat ids and does not list joined chats to honor them", async () => {
    const { fetchImpl, calls } = feishuFetch({
      joinedChats: joinedChatFixture([{ chat_id: JOINED_GROUP_ID, name: "从未被艾特的群" }]),
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const asTarget = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "不要用 ID",
      idempotencyKey: "k-chat-id-still-rejected",
      target: JOINED_GROUP_ID,
    });
    expect(asTarget).toEqual({ ok: false, error: "target_invalid" });
    expect(messageApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
    expect(contactApiCalls(calls)).toHaveLength(0);
  });
});

describe("feishu_send_direct with an open inbound capability", () => {
  it("still rejects an omitted target while a reply capability is open", async () => {
    const { fetchImpl, calls } = feishuFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const inbound = await orch.handleFeishuMessage(APP, parsedP2p());
    expect(inbound.relayCapability).toBeTruthy();
    const blocked = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "不要省略目标", idempotencyKey: "k-open-omit" });
    expect(blocked).toEqual({ ok: false, error: "use_feishu_send_reply" });
    expect(messageApiCalls(calls)).toHaveLength(0);
    expect(contactApiCalls(calls)).toHaveLength(0);
    expect(joinedChatApiCalls(calls)).toHaveLength(0);
    const ctx = await store.getContext(inbound.relayCapability!, 5_000);
    expect(ctx?.replyCompleted).toBeFalsy();
  });

  it("rejects a target that uniquely resolves to the current p2p conversation", async () => {
    const { fetchImpl, calls } = feishuFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    await rememberThenClose(orch, store, 5_000, parsedP2p());
    const inbound = await orch.handleFeishuMessage(APP, parsedP2p({ messageId: "om_inboundp2p0000003", text: "再向我发" }));
    const blocked = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "不应直接发回当前私聊",
      idempotencyKey: "k-open-same-p2p",
      target: "试点用户",
    });
    expect(blocked).toEqual({ ok: false, error: "use_feishu_send_reply" });
    expect(messageApiCalls(calls)).toHaveLength(0);
    const ctx = await store.getContext(inbound.relayCapability!, 5_000);
    expect(ctx?.replyCompleted).toBeFalsy();
  });

  it("rejects a target that uniquely resolves to the current group conversation", async () => {
    const { fetchImpl, calls } = feishuFetch({ chatId: GROUP_ID });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const inbound = await orch.handleFeishuMessage(APP, {
      messageId: "om_inboundgroup000003",
      chatId: GROUP_ID,
      chatKind: "group",
      senderOpenId: "ou_groupmember0000001",
      chatName: "项目群",
      text: "@bot 在群里说",
      mentionedBot: true,
    });
    const blocked = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "不应直接发回当前群",
      idempotencyKey: "k-open-same-group",
      target: "项目群",
    });
    expect(blocked).toEqual({ ok: false, error: "use_feishu_send_reply" });
    expect(messageApiCalls(calls)).toHaveLength(0);
    const ctx = await store.getContext(inbound.relayCapability!, 5_000);
    expect(ctx?.replyCompleted).toBeFalsy();
  });

  it("sends to another known group, does not consume the inbound capability, and still allows feishu_send_reply", async () => {
    const { fetchImpl, calls } = feishuFetch({ chatId: GROUP_ID });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    await rememberThenClose(orch, store, 5_000, {
      messageId: "om_inboundgroup000004",
      chatId: GROUP_ID,
      chatKind: "group",
      senderOpenId: "ou_groupmember0000001",
      chatName: "内部测试群",
      text: "@bot 建档",
      mentionedBot: true,
    });
    const inbound = await orch.handleFeishuMessage(APP, parsedP2p({ messageId: "om_inboundp2p0000004", text: "请再向内部测试群发一条" }));
    expect(inbound.relayCapability).toBeTruthy();
    const sent = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "群测试消息",
      idempotencyKey: "k-open-other-group",
      target: "内部测试群",
    });
    expect(sent).toMatchObject({ ok: true, dryRun: false });
    const create = messageApiCalls(calls);
    expect(create).toHaveLength(1);
    expect(create[0]?.url).toBe("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id");
    expect(JSON.parse(create[0]!.body)).toMatchObject({ receive_id: GROUP_ID, msg_type: "text" });

    const mid = await store.getContext(inbound.relayCapability!, 5_000);
    expect(mid?.replyCompleted).toBeFalsy();

    const reply = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "已经发到群里了" });
    expect(reply).toMatchObject({ ok: true, dryRun: false });
    const after = await store.getContext(inbound.relayCapability!, 5_000);
    expect(after?.replyCompleted).toBe(true);
    const replyCalls = calls.filter((call) => call.url.includes("/open-apis/im/v1/messages/") && call.url.endsWith("/reply"));
    expect(replyCalls).toHaveLength(1);
    expect(messageApiCalls(calls)).toHaveLength(1);
  });

  it("sends to another allowlisted person while a p2p reply capability stays open", async () => {
    const { fetchImpl, calls } = feishuFetch({ chatId: "oc_allowlistp2pchat001" });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({
      config: liveConfig({
        bindings: [
          binding({
            directAllowlist: [
              { alias: "同事甲", kind: "p2p", receiveIdType: "open_id", receiveId: ALLOW_OPEN_ID },
            ],
          }),
        ],
      }),
      store,
      fetchImpl,
      now: () => 5_000,
    });
    const inbound = await orch.handleFeishuMessage(APP, parsedP2p());
    const sent = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng",
      text: "发给另一个人",
      idempotencyKey: "k-open-other-person",
      target: "同事甲",
    });
    expect(sent).toMatchObject({ ok: true, dryRun: false });
    const create = messageApiCalls(calls);
    expect(create).toHaveLength(1);
    expect(create[0]?.url).toContain("receive_id_type=open_id");
    expect(JSON.parse(create[0]!.body).receive_id).toBe(ALLOW_OPEN_ID);
    const mid = await store.getContext(inbound.relayCapability!, 5_000);
    expect(mid?.replyCompleted).toBeFalsy();
    const reply = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "私聊回复" });
    expect(reply).toMatchObject({ ok: true, dryRun: false });
  });

  it("keeps original resolution errors instead of use_feishu_send_reply", async () => {
    const { fetchImpl, calls } = feishuFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({
      config: liveConfig({
        bindings: [
          binding({
            directAllowlist: [
              { alias: "Alice Smith", kind: "p2p", receiveIdType: "open_id", receiveId: "ou_differentuser0001" },
            ],
          }),
        ],
      }),
      store,
      fetchImpl,
      now: () => 5_000,
    });
    await rememberThenClose(orch, store, 5_000, parsedP2p({ senderName: "Alice Smith" }));
    await orch.handleFeishuMessage(
      APP,
      parsedP2p({ messageId: "om_inboundp2p0000005", text: "还有未完成回复", senderName: "Alice Smith" })
    );
    const missing = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "x", idempotencyKey: "k-open-missing", target: "陌生人" });
    const invalid = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "x", idempotencyKey: "k-open-invalid", target: OPEN_ID });
    const ambiguous = await orch.completeFeishuDirect({ bindingId: "pilot-jiang-sicheng", text: "x", idempotencyKey: "k-open-ambig", target: "Alice Smith" });
    expect(missing).toEqual({ ok: false, error: "target_not_found" });
    expect(invalid).toEqual({ ok: false, error: "target_invalid" });
    expect(ambiguous).toEqual({ ok: false, error: "target_ambiguous" });
    expect(messageApiCalls(calls)).toHaveLength(0);
  });
});
