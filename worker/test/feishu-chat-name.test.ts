/**
 * Group inbound names, feishu_list_chats, and the 2 hour capability TTL.
 * Ids here are fixtures, not live Feishu chats.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CAPABILITY_TTL_MS, loadWorkerConfig, type BindingConfig, type RelayConfig } from "../src/config";
import type { Env } from "../src/env";
import {
  JOINED_CHAT_LOOKUP_MAX_CHATS,
  isFeishuChatInfoUrl,
  isFeishuJoinedChatListUrl,
  listJoinedChatDisplayNames,
  lookupChatDisplayNameById,
} from "../src/feishu/joined-chat-lookup";
import { handleListChatsCall } from "../src/mcp/create-mcp-server";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { ParsedFeishuMessage } from "../src/types";

const PILOT = "pilot-jiang-sicheng";
const WU = "pilot-wu-sichun";
const APP = "cli_chatnamefixture01";
const WU_APP = "cli_wuchatnamefix01";
const SECRET = "fixture-app-secret-value";
const WU_SECRET = "fixture-wu-secret-value1";
const SHARED = "test-mcp-bearer-secret-32chars";
const WU_BEARER = "fixture-wu-mcp-bearer-32chars";
const BAD_BEARER = "fixture-bad-mcp-bearer-32ch";
const WEBHOOK = "https://grok.example/routine";
const TOKEN = "t-chat-name-fixture";
const CHAT = "oc_chatnamegroup0001";
const CHAT_B = "oc_chatnamegroup0002";
const CHAT_C = "oc_chatnamegroup0003";
const CHAT_ID_NAME = "oc_nameshapedchat0001";
const SENDER = "ou_chatnamesender0001";

type Envelope = {
  feishu: { chat_id: string; chat_kind: string; chat_name?: string; sender_open_id: string };
  message: { text: string };
};

function binding(partial?: Partial<BindingConfig>): BindingConfig {
  return {
    bindingId: PILOT,
    feishuAppId: APP,
    feishuAppSecret: SECRET,
    feishuDomain: "https://open.feishu.cn",
    grokWebhookUrl: WEBHOOK,
    grokWebhookBearer: "whsec_vitest_only",
    directAllowlist: [],
    ...partial,
  };
}

function config(extra?: Partial<RelayConfig>): RelayConfig {
  return {
    masterDryRun: false,
    grokDispatchLive: true,
    feishuEgressLive: false,
    mcpHttpBearer: SHARED,
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 60_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: null,
    bindings: [binding()],
    ...extra,
  };
}

function group(partial?: Partial<ParsedFeishuMessage>): ParsedFeishuMessage {
  return {
    messageId: "om_chatname000000001",
    chatId: CHAT,
    chatKind: "group",
    senderOpenId: SENDER,
    senderName: "群里的人",
    text: "@bot 在哪个群",
    mentionedBot: true,
    ...partial,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function chatInfoBody(name: string | undefined) {
  return { code: 0, data: { name, owner_id: "ou_shouldnotleak0001", chat_mode: "group" } };
}

function nameFetch(opts?: {
  name?: string | "permission" | "throw" | "timeout";
  names?: string[];
}) {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url === WEBHOOK) return new Response("ok", { status: 200 });
    if (url.includes("tenant_access_token")) {
      return jsonResponse({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
    }
    if (url.includes("/open-apis/im/v1/messages")) {
      return jsonResponse({ code: 0, data: { has_more: false, items: [] } });
    }
    if (isFeishuChatInfoUrl(url)) {
      if (opts?.name === "throw") throw new Error("chat info down");
      if (opts?.name === "timeout") {
        if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
        await new Promise((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("hung")), 5_000);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("aborted", "AbortError"));
          });
        });
        throw new DOMException("aborted", "AbortError");
      }
      if (opts?.name === "permission") {
        return jsonResponse({ code: 99991672, msg: "forbidden" }, 403);
      }
      const queue = opts?.names;
      const name = queue ? queue.shift() : opts?.name;
      return jsonResponse(chatInfoBody(typeof name === "string" ? name : undefined));
    }
    throw new Error(`unexpected url ${url}`);
  });
  return { fetchImpl, calls };
}

function envelopes(fetchImpl: ReturnType<typeof nameFetch>["fetchImpl"]): Envelope[] {
  return fetchImpl.mock.calls
    .filter((call) => String(call[0]) === WEBHOOK)
    .map((call) => JSON.parse(String(call[1]?.body ?? "")) as Envelope);
}

describe("group inbound chat name", () => {
  it("puts the live group name on the envelope and refreshes the known target after a rename", async () => {
    const names = ["旧群名", "  新群名  "];
    const { fetchImpl, calls } = nameFetch({ names });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });

    const first = await orch.handleFeishuMessage(APP, group());
    const renamed = await orch.handleFeishuMessage(APP, group({ messageId: "om_chatname000000002", text: "@bot 改名了" }));
    expect(first.action).toBe("dispatched");
    expect(renamed.action).toBe("dispatched");

    const bodies = envelopes(fetchImpl);
    expect(bodies[0]?.feishu.chat_name).toBe("旧群名");
    expect(bodies[1]?.feishu.chat_name).toBe("新群名");
    expect(bodies[1]?.feishu.chat_id).toBe(CHAT);
    expect(bodies[1]?.feishu.chat_name).not.toContain("oc_");
    expect(JSON.stringify(bodies[1]?.feishu)).not.toContain("ou_shouldnotleak0001");
    expect(JSON.stringify(bodies[1])).not.toContain(TOKEN);
    expect(JSON.stringify(bodies[1])).not.toContain(SECRET);

    const known = await store.listKnownDirectTargets(PILOT);
    expect(known).toEqual([
      expect.objectContaining({
        kind: "group",
        receiveId: CHAT,
        receiveIdType: "chat_id",
        displayName: "新群名",
      }),
    ]);
    expect(calls.filter((url) => isFeishuChatInfoUrl(url))).toHaveLength(2);
    expect(calls.some((url) => isFeishuJoinedChatListUrl(url))).toBe(false);
  });

  it("still dispatches and keeps the cached name when the lookup is forbidden, throws, or times out", async () => {
    const seeded = nameFetch({ name: "还在的群名" });
    const store = new MemoryRelayStore();
    const seededOrch = new RelayOrchestrator({
      config: config(),
      store,
      fetchImpl: seeded.fetchImpl,
      now: () => 5_000,
    });
    expect((await seededOrch.handleFeishuMessage(APP, group())).action).toBe("dispatched");

    const denied = nameFetch({ name: "permission" });
    const deniedOrch = new RelayOrchestrator({ config: config(), store, fetchImpl: denied.fetchImpl, now: () => 6_000 });
    const deniedResult = await deniedOrch.handleFeishuMessage(
      APP,
      group({ messageId: "om_chatname000000003", text: "@bot 没权限" })
    );
    expect(deniedResult.action).toBe("dispatched");
    const deniedBody = envelopes(denied.fetchImpl).at(-1);
    expect(deniedBody?.feishu.chat_name).toBeUndefined();
    expect(deniedBody?.message.text).toBe("@bot 没权限");
    expect(JSON.stringify(deniedBody)).not.toContain(TOKEN);

    const thrown = nameFetch({ name: "throw" });
    const thrownOrch = new RelayOrchestrator({ config: config(), store, fetchImpl: thrown.fetchImpl, now: () => 7_000 });
    const thrownResult = await thrownOrch.handleFeishuMessage(
      APP,
      group({ messageId: "om_chatname000000004", text: "@bot 接口挂了" })
    );
    expect(thrownResult.action).toBe("dispatched");
    expect(envelopes(thrown.fetchImpl).at(-1)?.feishu.chat_name).toBeUndefined();

    const timedOut = await lookupChatDisplayNameById(binding(), CHAT, {
      fetchImpl: nameFetch({ name: "timeout" }).fetchImpl,
      tokenTimeoutMs: 30,
      requestTimeoutMs: 30,
    });
    expect(timedOut).toEqual({});

    const known = await store.listKnownDirectTargets(PILOT);
    expect(known).toEqual([
      expect.objectContaining({ receiveId: CHAT, displayName: "还在的群名" }),
    ]);
  });

  it("does not look up or attach a group name for p2p, and drops an id-shaped name", async () => {
    const { fetchImpl, calls } = nameFetch({ name: CHAT_ID_NAME });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });
    const p2p = await orch.handleFeishuMessage(APP, {
      messageId: "om_chatnamep2p000001",
      chatId: "oc_chatnamep2p000001",
      chatKind: "p2p",
      senderOpenId: SENDER,
      senderName: "试点用户",
      text: "私聊",
      mentionedBot: false,
    });
    expect(p2p.action).toBe("dispatched");
    expect(envelopes(fetchImpl)[0]?.feishu.chat_name).toBeUndefined();
    expect(calls.some((url) => isFeishuChatInfoUrl(url))).toBe(false);

    const shaped = await orch.handleFeishuMessage(
      APP,
      group({ messageId: "om_chatname000000005", chatId: CHAT_ID_NAME, text: "@bot 名字像 id" })
    );
    expect(shaped.action).toBe("dispatched");
    const shapedBody = envelopes(fetchImpl).at(-1);
    expect(shapedBody?.feishu.chat_name).toBeUndefined();
    expect(JSON.stringify(shapedBody?.feishu)).not.toContain(`"chat_name"`);
    const known = await store.listKnownDirectTargets(PILOT);
    expect(known.find((item) => item.receiveId === CHAT_ID_NAME)?.displayName).toBeUndefined();
  });
});

describe("feishu_list_chats", () => {
  it("returns current display names across pages and never the raw ids", async () => {
    const pages = [
      {
        items: [
          { chat_id: CHAT, name: "  甲群  " },
          { chat_id: CHAT_B, name: "乙群", chat_mode: "group" },
          { chat_id: "oc_dissolvedchat0001", name: "已解散", chat_status: "dissolved" },
          { chat_id: "oc_p2pshouldskip0001", name: "单聊", chat_mode: "p2p" },
        ],
        has_more: true,
        page_token: "next-page",
      },
      {
        items: [
          { chat_id: CHAT_C, name: "丙群" },
          { chat_id: CHAT_ID_NAME, name: CHAT_ID_NAME },
          { chat_id: "oc_blanknamechat00001", name: "   " },
        ],
        has_more: false,
      },
    ];
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
      }
      if (!isFeishuJoinedChatListUrl(url)) throw new Error(`unexpected url ${url}`);
      const page = new URL(url).searchParams.get("page_token") ? pages[1] : pages[0];
      return jsonResponse({ code: 0, data: page });
    });
    const listed = await listJoinedChatDisplayNames(binding(), { fetchImpl });
    expect(listed).toEqual({ ok: true, names: ["甲群", "乙群", "丙群"] });
    expect(JSON.stringify(listed)).not.toContain(CHAT);
    expect(JSON.stringify(listed)).not.toContain(CHAT_B);
    expect(JSON.stringify(listed)).not.toContain(CHAT_C);
    expect(JSON.stringify(listed)).not.toContain(CHAT_ID_NAME);
    expect(JSON.stringify(listed)).not.toContain("chat_id");
    expect(JSON.stringify(listed)).not.toContain(TOKEN);
    expect(JSON.stringify(listed)).not.toContain("next-page");
    const listUrls = seen.filter((url) => isFeishuJoinedChatListUrl(url));
    expect(listUrls).toHaveLength(2);
    expect(listUrls[0]).toContain("page_size=100");
    expect(listUrls[0]).toContain("sort_type=ByCreateTimeAsc");
    expect(listUrls[1]).toContain("page_token=next-page");
  });

  it("returns feishu_chat_list_permission and feishu_chat_list_too_large without ids", async () => {
    const forbidden = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("tenant_access_token")) return jsonResponse({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
      return jsonResponse({ code: 99991663, msg: "forbidden" }, 403);
    });
    const denied = await listJoinedChatDisplayNames(binding(), { fetchImpl: forbidden });
    expect(denied).toEqual({ ok: false, error: "feishu_chat_list_permission" });
    expect(JSON.stringify(denied)).not.toContain(TOKEN);
    expect(JSON.stringify(denied)).not.toContain(CHAT);

    const tooMany = Array.from({ length: JOINED_CHAT_LOOKUP_MAX_CHATS + 1 }, (_, index) => ({
      chat_id: `oc_toomany${String(index).padStart(8, "0")}`,
      name: `群${index}`,
    }));
    const huge = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("tenant_access_token")) return jsonResponse({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
      return jsonResponse({ code: 0, data: { items: tooMany, has_more: false } });
    });
    const capped = await listJoinedChatDisplayNames(binding(), { fetchImpl: huge });
    expect(capped).toEqual({ ok: false, error: "feishu_chat_list_too_large" });
    expect(JSON.stringify(capped)).not.toContain("oc_toomany");
  });

  it("selects the binding from mcp_bearer, fail-closes a bad one, and does not leak ids", async () => {
    const jiang = binding();
    const wu = binding({
      bindingId: WU,
      feishuAppId: WU_APP,
      feishuAppSecret: WU_SECRET,
      mcpHttpBearer: WU_BEARER,
    });
    const relay = config({ bindings: [jiang, wu] });
    const store = new MemoryRelayStore();
    const calls: Array<{ url: string; body: string }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = String(init?.body ?? "");
      calls.push({ url, body });
      if (url.includes("tenant_access_token")) {
        const appId = JSON.parse(body).app_id as string;
        return jsonResponse({ code: 0, tenant_access_token: `t-${appId}`, expire: 7200 });
      }
      if (!isFeishuJoinedChatListUrl(url)) throw new Error(`unexpected url ${url}`);
      const appId = calls.filter((call) => call.url.includes("tenant_access_token")).at(-1);
      const parsed = appId ? (JSON.parse(appId.body).app_id as string) : "";
      const name = parsed === WU_APP ? "吴的群" : "蒋的群";
      const chatId = parsed === WU_APP ? CHAT_B : CHAT;
      return jsonResponse({
        code: 0,
        data: { items: [{ chat_id: chatId, name, owner_id: SENDER }], has_more: false },
      });
    });
    const orch = new RelayOrchestrator({ config: relay, store, fetchImpl, now: () => 5_000 });

    const header = await handleListChatsCall(orch, PILOT, relay, undefined);
    expect(header).toEqual({ ok: true, chat_names: ["蒋的群"] });
    expect(JSON.stringify(header)).not.toContain(CHAT);
    expect(JSON.stringify(header)).not.toContain("chat_id");
    expect(JSON.stringify(header)).not.toContain(SENDER);
    expect(JSON.stringify(header)).not.toContain(SECRET);

    const padded = await handleListChatsCall(orch, PILOT, relay, { mcp_bearer: `  ${WU_BEARER}  ` });
    expect(padded).toEqual({ ok: true, chat_names: ["吴的群"] });
    const tokenApps = calls
      .filter((call) => call.url.includes("tenant_access_token"))
      .map((call) => JSON.parse(call.body).app_id as string);
    expect(tokenApps).toEqual([APP, WU_APP]);
    expect(calls.some((call) => call.body.includes(WU_SECRET) && call.body.includes(SECRET))).toBe(false);
    expect(await store.listKnownDirectTargets(WU)).toEqual([]);
    expect(await store.listKnownDirectTargets(PILOT)).toEqual([]);

    const before = calls.length;
    const bad = await handleListChatsCall(orch, PILOT, relay, { mcp_bearer: BAD_BEARER });
    expect(bad).toEqual({ ok: false, error: "invalid_mcp_bearer" });
    expect(JSON.stringify(bad)).not.toContain(BAD_BEARER);
    expect(calls).toHaveLength(before);

    const empty = await handleListChatsCall(orch, PILOT, relay, { mcp_bearer: "   " });
    expect(empty).toEqual({ ok: false, error: "invalid_mcp_bearer" });
    expect(calls).toHaveLength(before);

    const injected = await handleListChatsCall(orch, PILOT, relay, { chat_id: CHAT, mcp_bearer: WU_BEARER });
    expect(injected).toEqual({ ok: false, error: "unexpected_recipient_field" });
    expect(calls).toHaveLength(before);

    const tool = readFileSync(new URL("../src/mcp/create-mcp-server.ts", import.meta.url), "utf8");
    expect(tool).toContain('server.registerTool(\n    "feishu_list_chats"');
    expect(tool).toContain("不返回 chat_id");
    expect(tool).toContain("resolveDirectSendCaller");
    const replyAt = tool.indexOf('server.registerTool(\n    "feishu_send_reply"');
    const skipAt = tool.indexOf('server.registerTool(\n    "feishu_skip_reply"');
    const directAt = tool.indexOf('server.registerTool(\n    "feishu_send_direct"');
    expect(tool.slice(replyAt, directAt)).not.toContain("feishu_list_chats");
    expect(tool.slice(skipAt, directAt)).not.toContain("mcp_bearer");
  });
});

describe("relay capability TTL", () => {
  it("defaults to 2 hours, stays valid past 27 minutes, and expires at the new TTL", async () => {
    const bare = loadWorkerConfig({ RELAY_MCP_HTTP_BEARER: SHARED } as Env);
    expect(bare.capabilityTtlMs).toBe(7_200_000);
    expect(bare.capabilityTtlMs).toBe(DEFAULT_CAPABILITY_TTL_MS);
    const override = loadWorkerConfig({
      RELAY_MCP_HTTP_BEARER: SHARED,
      RELAY_CAPABILITY_TTL_MS: "900000",
    } as Env);
    expect(override.capabilityTtlMs).toBe(900_000);

    let now = 1_000_000;
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({
      config: config({ capabilityTtlMs: bare.capabilityTtlMs, grokDispatchLive: false }),
      store,
      fetchImpl: vi.fn(async () => new Response("ok", { status: 200 })),
      now: () => now,
    });
    const early = await orch.handleFeishuMessage(APP, {
      messageId: "om_ttlstillopen00001",
      chatId: "oc_ttlchat0000000001",
      chatKind: "p2p",
      senderOpenId: SENDER,
      senderName: "试点用户",
      text: "长任务",
      mentionedBot: false,
    });
    expect(early.action).toBe("dispatched");
    const created = now;
    now = created + 27 * 60 * 1000;
    expect(await store.getContext(early.relayCapability!, now)).toBeTruthy();
    const still = await orch.completeFeishuReply({ capabilityToken: early.relayCapability!, text: "做完了" });
    expect(still).toMatchObject({ ok: true, dryRun: true });

    const lateInbound = await orch.handleFeishuMessage(APP, {
      messageId: "om_ttlexpires0000001",
      chatId: "oc_ttlchat0000000001",
      chatKind: "p2p",
      senderOpenId: SENDER,
      senderName: "试点用户",
      text: "再来一条",
      mentionedBot: false,
    });
    const lateCreated = now;
    now = lateCreated + DEFAULT_CAPABILITY_TTL_MS;
    expect(await store.getContext(lateInbound.relayCapability!, now)).toBeUndefined();
    const expired = await orch.completeFeishuReply({ capabilityToken: lateInbound.relayCapability!, text: "太晚" });
    expect(expired).toEqual({ ok: false, error: "invalid_or_expired_capability" });

    const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    const contract = readFileSync(new URL("../../docs/WORKER_DEPLOYMENT_CONTRACT.md", import.meta.url), "utf8");
    const stage = readFileSync(new URL("../../docs/STAGE_FEISHU_CHAT_ZH.md", import.meta.url), "utf8");
    const template = readFileSync(new URL("../../docs/FEISHU_CONNECTOR_TEMPLATE_ZH.md", import.meta.url), "utf8");
    expect(toml).toContain('RELAY_CAPABILITY_TTL_MS = "7200000"');
    expect(toml).not.toContain("900000");
    expect(contract).toContain("`7200000`");
    expect(contract).toContain("2 h");
    expect(contract).not.toContain("900000");
    expect(contract).not.toContain("15 min");
    expect(stage).toContain("默认 2 小时");
    expect(stage).not.toContain("默认 15 分钟");
    expect(stage).not.toContain("15 分钟过期");
    expect(template).toContain("capability_ttl_ms: 7200000");
    expect(stage).toContain("feishu_list_chats");
    expect(stage).toContain("feishu.chat_name");
    expect(contract).toContain("feishu_list_chats");
  });
});
