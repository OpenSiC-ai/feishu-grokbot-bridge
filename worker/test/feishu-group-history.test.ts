import { describe, expect, it, vi } from "vitest";
import type { RelayConfig } from "../src/config";
import {
  GROUP_HISTORY_PAGE_SIZE,
  isFeishuGroupHistoryUrl,
  loadDirectReplyContext,
  loadGroupMentionContext,
} from "../src/feishu/group-history";
import { parseImMessageReceiveV1 } from "../src/feishu/message-parse";
import { buildGrokDispatchBody } from "../src/grok/dispatch-body";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { ParsedFeishuMessage } from "../src/types";

const APP = "cli_vitestnotarealapp";
const SECRET = "vitest-app-secret-value";
const TOKEN = "t-vitest-token";
const CHAT_ID = "oc_grouphistorychat01";
const SENDER = "ou_groupsender0000001";
const OTHER = "ou_groupother00000001";
const BOT = "ou_botopen00000000001";
const CURRENT = "om_currentmention0001";
const PARENT = "om_parentmessage00001";
const OLDER = "om_oldermessage000001";
const DELETED = "om_deletedmessage0001";
const WEBHOOK = "https://grok.example/routine";

function parsedGroup(overrides?: Partial<ParsedFeishuMessage>): ParsedFeishuMessage {
  return {
    messageId: CURRENT,
    chatId: CHAT_ID,
    chatKind: "group",
    senderOpenId: SENDER,
    senderName: "群里的人",
    text: "@bot 看一下前面",
    mentionedBot: true,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function messageItem(opts: {
  messageId: string;
  text?: string;
  msgType?: string;
  deleted?: boolean;
  senderId?: string;
  senderType?: string;
  senderName?: string;
  createTime?: string;
}) {
  return {
    message_id: opts.messageId,
    msg_type: opts.msgType ?? "text",
    deleted: opts.deleted ?? false,
    create_time: opts.createTime ?? "1700000000",
    sender: {
      id: opts.senderId ?? OTHER,
      id_type: "open_id",
      sender_type: opts.senderType ?? "user",
      name: opts.senderName,
    },
    body: opts.text !== undefined || !opts.msgType || opts.msgType === "text" ? { content: JSON.stringify({ text: opts.text ?? "" }) } : { content: "{}" },
  };
}

function historyFetch(opts?: {
  listStatus?: number;
  listBody?: unknown;
  getStatus?: number;
  getBody?: unknown;
  throwOnList?: boolean;
}) {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const items = [
    messageItem({ messageId: CURRENT, text: "@bot 看一下前面", senderId: SENDER, senderName: "群里的人" }),
    messageItem({ messageId: DELETED, text: "已撤回的话", deleted: true, senderName: "某人" }),
    messageItem({ messageId: OLDER, text: "先说一声", senderName: "同事乙" }),
    messageItem({ messageId: "om_botearliermsg00001", text: "我刚才回过", senderId: BOT, senderType: "app" }),
  ];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? "GET");
    const body = String(init?.body ?? "");
    calls.push({ url, method, body });
    if (url.includes("/tenant_access_token/internal")) {
      return jsonResponse({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
    }
    if (isFeishuGroupHistoryUrl(url) && url.includes("container_id_type=")) {
      if (opts?.throwOnList) throw new Error("network down");
      if (opts?.listStatus) return jsonResponse(opts.listBody ?? { code: 99991663, msg: "forbidden" }, opts.listStatus);
      return jsonResponse(opts?.listBody ?? { code: 0, data: { has_more: true, items } });
    }
    if (isFeishuGroupHistoryUrl(url) && url.includes(`/messages/${PARENT}`)) {
      if (opts?.getStatus) return jsonResponse(opts.getBody ?? { code: 99991663, msg: "forbidden" }, opts.getStatus);
      return jsonResponse(
        opts?.getBody ?? {
          code: 0,
          data: { items: [messageItem({ messageId: PARENT, text: "被回复的那句", senderName: "同事甲" })] },
        }
      );
    }
    if (url === WEBHOOK) return new Response("ok", { status: 200 });
    throw new Error(`unexpected url ${url}`);
  });
  return { fetchImpl, calls };
}

const P2P_CHAT = "oc_p2pquotechat000001";
const P2P_CURRENT = "om_p2pquoteok00000001";

function parsedP2p(overrides?: Partial<ParsedFeishuMessage>): ParsedFeishuMessage {
  return {
    messageId: P2P_CURRENT,
    chatId: P2P_CHAT,
    chatKind: "p2p",
    senderOpenId: SENDER,
    senderName: "Aaron",
    text: "OK",
    mentionedBot: false,
    ...overrides,
  };
}

function directReplyFetch(opts?: { getStatus?: number; getBody?: unknown; throwOnGet?: boolean }) {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? "GET");
    const body = String(init?.body ?? "");
    calls.push({ url, method, body });
    if (url.includes("/tenant_access_token/internal")) {
      return jsonResponse({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
    }
    if (url.includes("container_id_type=")) throw new Error(`p2p must not list chat history ${url}`);
    if (isFeishuGroupHistoryUrl(url) && url.includes(`/messages/${PARENT}`)) {
      if (opts?.throwOnGet) throw new Error("network down");
      if (opts?.getStatus) return jsonResponse(opts.getBody ?? { code: 99991663, msg: "forbidden" }, opts.getStatus);
      return jsonResponse(
        opts?.getBody ?? {
          code: 0,
          data: {
            items: [
              messageItem({
                messageId: PARENT,
                text: "上一句还在",
                senderId: BOT,
                senderType: "app",
                senderName: "吴思春",
              }),
            ],
          },
        }
      );
    }
    if (url === WEBHOOK) return new Response("ok", { status: 200 });
    throw new Error(`unexpected url ${url}`);
  });
  return { fetchImpl, calls };
}

function liveConfig(): RelayConfig {
  return {
    masterDryRun: false,
    grokDispatchLive: true,
    feishuEgressLive: false,
    mcpHttpBearer: "test-mcp-bearer-secret-32chars",
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 60_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: 4_102_444_800_000,
    bindings: [
      {
        bindingId: "pilot-jiang-sicheng",
        feishuAppId: APP,
        feishuAppSecret: SECRET,
        feishuDomain: "https://open.feishu.cn",
        botOpenId: BOT,
        grokWebhookUrl: WEBHOOK,
        grokWebhookBearer: "whsec_vitest_only",
      },
    ],
  };
}

describe("group history helpers", () => {
  it("matches the official list and get URLs without treating sends as history", () => {
    expect(
      isFeishuGroupHistoryUrl(
        `https://open.feishu.cn/open-apis/im/v1/messages?container_id_type=chat&container_id=${CHAT_ID}&sort_type=ByCreateTimeDesc&page_size=${GROUP_HISTORY_PAGE_SIZE}`
      )
    ).toBe(true);
    expect(isFeishuGroupHistoryUrl(`https://open.feishu.cn/open-apis/im/v1/messages/${PARENT}`)).toBe(true);
    expect(isFeishuGroupHistoryUrl("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id")).toBe(false);
  });

  it("loads one page of recent chat messages and the parent, skipping deleted and the current @ text", async () => {
    const { fetchImpl, calls } = historyFetch();
    const result = await loadGroupMentionContext(
      liveConfig().bindings[0]!,
      parsedGroup({ parentId: PARENT }),
      { fetchImpl, botOpenId: BOT }
    );
    expect(result.group_history_error).toBeUndefined();
    expect(result.group_recent).toEqual([
      { speaker: "机器人", text: "我刚才回过" },
      { speaker: "同事乙", text: "先说一声" },
    ]);
    expect(result.replied_to).toEqual({ speaker: "同事甲", text: "被回复的那句" });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(OTHER);
    expect(JSON.stringify(result)).not.toContain(CHAT_ID);
    expect(JSON.stringify(result)).not.toContain(CURRENT);
    const list = calls.find((call) => call.url.includes("container_id_type=chat"));
    expect(list?.url).toContain("sort_type=ByCreateTimeDesc");
    expect(list?.url).toContain("page_size=20");
    expect(list?.url).toContain(`container_id=${CHAT_ID}`);
    expect(calls.filter((call) => call.url.includes("container_id_type="))).toHaveLength(1);
    expect(calls.some((call) => call.url.includes(`/messages/${PARENT}`))).toBe(true);
  });

  it("uses redacted role markers when no display name is returned, and does not invent names", async () => {
    const { fetchImpl } = historyFetch({
      listBody: {
        code: 0,
        data: {
          items: [
            messageItem({ messageId: OLDER, text: "无名的一句", senderId: OTHER }),
            messageItem({ messageId: "om_fromcurrentsender01", text: "我也说过", senderId: SENDER }),
          ],
        },
      },
    });
    const result = await loadGroupMentionContext(liveConfig().bindings[0]!, parsedGroup(), { fetchImpl, botOpenId: BOT });
    expect(result.group_recent).toEqual([
      { speaker: "发送人", text: "我也说过" },
      { speaker: expect.stringMatching(/^群成员·[0-9a-f]{4}$/), text: "无名的一句" },
    ]);
    expect(result.group_recent?.some((line) => line.speaker.includes("ou_"))).toBe(false);
  });

  it("returns a permission error without items when scopes are missing", async () => {
    const { fetchImpl } = historyFetch({ listStatus: 403, listBody: { code: 99991663, msg: "forbidden" } });
    const result = await loadGroupMentionContext(liveConfig().bindings[0]!, parsedGroup(), { fetchImpl });
    expect(result).toEqual({ group_history_error: "feishu_group_history_permission" });
  });

  it("still records a group history error when the parent get says the message was deleted", async () => {
    const { fetchImpl } = historyFetch({ getStatus: 400, getBody: { code: 230110, msg: "deleted" } });
    const result = await loadGroupMentionContext(
      liveConfig().bindings[0]!,
      parsedGroup({ parentId: PARENT }),
      { fetchImpl, botOpenId: BOT }
    );
    expect(result.replied_to).toBeUndefined();
    expect(result.group_history_error).toBe("feishu_group_history_unavailable");
    expect(result.group_recent?.length).toBeGreaterThan(0);
  });
});

describe("group @ dispatch context", () => {
  it("adds temporary group context to the envelope and does not store it in prior_turns", async () => {
    const { fetchImpl, calls } = historyFetch();
    const store = new MemoryRelayStore();
    await store.appendTurn("pilot-jiang-sicheng", CHAT_ID, SENDER, undefined, { role: "user", text: "上一轮只跟这个发送人说" });
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.handleFeishuMessage(APP, parsedGroup({ parentId: PARENT }));
    expect(result.action).toBe("dispatched");
    const webhook = calls.find((call) => call.url === WEBHOOK);
    const envelope = JSON.parse(webhook!.body) as {
      message: {
        text: string;
        prior_turns?: string[];
        group_recent?: Array<{ speaker: string; text: string }>;
        replied_to?: { speaker: string; text: string };
      };
    };
    expect(envelope.message.text).toBe("@bot 看一下前面");
    expect(envelope.message.prior_turns).toEqual(["user:上一轮只跟这个发送人说"]);
    expect(envelope.message.group_recent).toEqual([
      { speaker: "机器人", text: "我刚才回过" },
      { speaker: "同事乙", text: "先说一声" },
    ]);
    expect(envelope.message.replied_to).toEqual({ speaker: "同事甲", text: "被回复的那句" });
    expect(webhook!.body).not.toContain(TOKEN);
    expect(webhook!.body).not.toContain(OTHER);
    const stored = await store.getTurns("pilot-jiang-sicheng", CHAT_ID, SENDER, undefined);
    expect(stored).toEqual(["user:上一轮只跟这个发送人说", "user:@bot 看一下前面"]);
    expect(stored.join("")).not.toContain("先说一声");
  });

  it("does not fetch group history for p2p or unmentioned group traffic", async () => {
    const { fetchImpl, calls } = historyFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    await orch.handleFeishuMessage(APP, {
      messageId: "om_p2ponly0000000001",
      chatId: "oc_p2pchat0000000001",
      chatKind: "p2p",
      senderOpenId: SENDER,
      text: "私聊",
      mentionedBot: false,
    });
    expect(calls.some((call) => isFeishuGroupHistoryUrl(call.url))).toBe(false);
    const plain = JSON.parse(calls.find((call) => call.url === WEBHOOK)!.body) as {
      message: { replied_to?: unknown; group_recent?: unknown };
    };
    expect(plain.message.replied_to).toBeUndefined();
    expect(plain.message.group_recent).toBeUndefined();
    expect(calls.find((call) => call.url === WEBHOOK)!.body).not.toContain('"replied_to"');
    const skipped = parseImMessageReceiveV1(
      {
        message: {
          message_id: "om_unmentioned0000001",
          chat_id: CHAT_ID,
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "没人@机器人" }),
        },
        sender: { sender_id: { open_id: SENDER } },
      },
      BOT
    );
    expect(skipped).toEqual({ ok: false, reason: "group_not_mentioned" });
  });

  it("still dispatches when history permission is missing, with a redacted error", async () => {
    const { fetchImpl, calls } = historyFetch({ listStatus: 403, listBody: { code: 99991663, msg: "forbidden" } });
    const store = new MemoryRelayStore();
    await store.appendTurn("pilot-jiang-sicheng", CHAT_ID, SENDER, undefined, { role: "user", text: "上一轮" });
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.handleFeishuMessage(APP, parsedGroup());
    expect(result.action).toBe("dispatched");
    const envelope = JSON.parse(calls.find((call) => call.url === WEBHOOK)!.body) as {
      message: { text: string; prior_turns?: string[]; group_recent?: unknown; group_history_error?: string };
    };
    expect(envelope.message.text).toBe("@bot 看一下前面");
    expect(envelope.message.prior_turns).toEqual(["user:上一轮"]);
    expect(envelope.message.group_recent).toBeUndefined();
    expect(envelope.message.group_history_error).toBe("feishu_group_history_permission");
    expect(JSON.stringify(envelope)).not.toContain(TOKEN);
  });

  it("still dispatches when the list call throws", async () => {
    const { fetchImpl, calls } = historyFetch({ throwOnList: true });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.handleFeishuMessage(APP, parsedGroup());
    expect(result.action).toBe("dispatched");
    const envelope = JSON.parse(calls.find((call) => call.url === WEBHOOK)!.body) as {
      message: { group_history_error?: string };
    };
    expect(envelope.message.group_history_error).toBe("feishu_group_history_unavailable");
  });

  it("keeps group_recent after prior_turns in the serialized packet, behind the gate fields", () => {
    const raw = JSON.stringify(
      buildGrokDispatchBody({
        capabilityToken: "rcap_gate_must_stay_visible_0123456789",
        correlationId: "corr-gate-visible",
        bindingId: "pilot-jiang-sicheng",
        feishuAppId: APP,
        chatId: CHAT_ID,
        chatKind: "group",
        messageId: CURRENT,
        senderOpenId: SENDER,
        mentionedBot: true,
        text: "@bot 看一下前面",
        priorTurns: ["user:上一轮"],
        groupRecent: [{ speaker: "同事乙", text: "先说一声" }],
      })
    );
    expect(raw.indexOf('"relay_capability"')).toBeLessThan(raw.indexOf('"prior_turns"'));
    expect(raw.indexOf('"prior_turns"')).toBeLessThan(raw.indexOf('"group_recent"'));
  });

  it("reads optional thread_id from the inbound event without changing unmentioned skip", () => {
    const parsed = parseImMessageReceiveV1(
      {
        message: {
          message_id: CURRENT,
          chat_id: CHAT_ID,
          chat_type: "group",
          message_type: "text",
          thread_id: "omt_topicplaceholder01",
          parent_id: PARENT,
          content: JSON.stringify({ text: "@bot 话题里" }),
          mentions: [{ id: { open_id: BOT } }],
        },
        sender: { sender_id: { open_id: SENDER }, name: "群里的人" },
      },
      BOT
    );
    expect(parsed).toMatchObject({
      ok: true,
      message: { threadId: "omt_topicplaceholder01", parentId: PARENT, mentionedBot: true },
    });
  });
});

describe("p2p quote reply", () => {
  it("reads parent_id on a p2p event", () => {
    const parsed = parseImMessageReceiveV1(
      {
        message: {
          message_id: P2P_CURRENT,
          chat_id: P2P_CHAT,
          chat_type: "p2p",
          message_type: "text",
          parent_id: PARENT,
          content: JSON.stringify({ text: "OK" }),
        },
        sender: { sender_id: { open_id: SENDER }, name: "Aaron" },
      },
      BOT
    );
    expect(parsed).toMatchObject({
      ok: true,
      message: { chatKind: "p2p", parentId: PARENT, text: "OK", mentionedBot: false },
    });
  });

  it("adds replied_to for a p2p parent and does not list chat history or store the parent", async () => {
    const { fetchImpl, calls } = directReplyFetch();
    const store = new MemoryRelayStore();
    await store.appendTurn("pilot-jiang-sicheng", P2P_CHAT, SENDER, undefined, { role: "user", text: "上一轮" });
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.handleFeishuMessage(APP, parsedP2p({ parentId: PARENT }));
    expect(result.action).toBe("dispatched");
    const webhook = calls.find((call) => call.url === WEBHOOK);
    const envelope = JSON.parse(webhook!.body) as {
      message: {
        text: string;
        prior_turns?: string[];
        group_recent?: unknown;
        group_history_error?: string;
        replied_to?: { speaker: string; text: string };
      };
    };
    expect(envelope.message.text).toBe("OK");
    expect(envelope.message.prior_turns).toEqual(["user:上一轮"]);
    expect(envelope.message.replied_to).toEqual({ speaker: "吴思春", text: "上一句还在" });
    expect(envelope.message.group_recent).toBeUndefined();
    expect(envelope.message.group_history_error).toBeUndefined();
    expect(JSON.stringify(envelope.message.replied_to)).not.toContain(PARENT);
    expect(JSON.stringify(envelope.message.replied_to)).not.toContain(SENDER);
    expect(JSON.stringify(envelope.message.replied_to)).not.toContain(P2P_CHAT);
    expect(JSON.stringify(envelope.message.replied_to)).not.toContain(P2P_CURRENT);
    expect(webhook!.body).not.toContain(TOKEN);
    expect(webhook!.body).not.toContain(SECRET);
    expect(calls.some((call) => call.url.includes("container_id_type="))).toBe(false);
    expect(calls.some((call) => call.url.includes(`/messages/${PARENT}`))).toBe(true);
    const stored = await store.getTurns("pilot-jiang-sicheng", P2P_CHAT, SENDER, undefined);
    expect(stored).toEqual(["user:上一轮", "user:OK"]);
    expect(stored.join("")).not.toContain("上一句还在");
  });

  it("omits replied_to when the p2p parent is deleted or withdrawn", async () => {
    const deletedBody = {
      code: 0,
      data: {
        items: [messageItem({ messageId: PARENT, text: "已撤回的上一句", deleted: true, senderName: "吴思春" })],
      },
    };
    const withdrawn = { code: 230110, msg: "The message was deleted." };
    for (const opts of [{ getBody: deletedBody }, { getStatus: 400, getBody: withdrawn }]) {
      const { fetchImpl, calls } = directReplyFetch(opts);
      const orch = new RelayOrchestrator({ config: liveConfig(), store: new MemoryRelayStore(), fetchImpl, now: () => 5_000 });
      const result = await orch.handleFeishuMessage(APP, parsedP2p({ parentId: PARENT, messageId: P2P_CURRENT }));
      expect(result.action).toBe("dispatched");
      const raw = calls.find((call) => call.url === WEBHOOK)!.body;
      const envelope = JSON.parse(raw) as { message: { text: string; replied_to?: unknown; group_history_error?: string } };
      expect(envelope.message.text).toBe("OK");
      expect(envelope.message.replied_to).toBeUndefined();
      expect(envelope.message.group_history_error).toBeUndefined();
      expect(raw).not.toContain("已撤回的上一句");
      expect(raw).not.toContain("The message was deleted.");
      expect(raw).not.toContain('"replied_to"');
      expect(calls.some((call) => call.url.includes("container_id_type="))).toBe(false);
    }
  });

  it("still dispatches a p2p quote when the parent get fails, without group history fields", async () => {
    const { fetchImpl, calls } = directReplyFetch({ getStatus: 403, getBody: { code: 99991663, msg: "forbidden" } });
    const orch = new RelayOrchestrator({ config: liveConfig(), store: new MemoryRelayStore(), fetchImpl, now: () => 5_000 });
    const result = await orch.handleFeishuMessage(APP, parsedP2p({ parentId: PARENT }));
    expect(result.action).toBe("dispatched");
    const envelope = JSON.parse(calls.find((call) => call.url === WEBHOOK)!.body) as {
      message: { text: string; replied_to?: unknown; group_recent?: unknown; group_history_error?: string };
    };
    expect(envelope.message.text).toBe("OK");
    expect(envelope.message.replied_to).toBeUndefined();
    expect(envelope.message.group_recent).toBeUndefined();
    expect(envelope.message.group_history_error).toBeUndefined();
    expect(calls.some((call) => call.url.includes("container_id_type="))).toBe(false);
  });

  it("does not call Feishu when the p2p event has no parent id", async () => {
    const { fetchImpl, calls } = directReplyFetch();
    const result = await loadDirectReplyContext(liveConfig().bindings[0]!, parsedP2p(), { fetchImpl, botOpenId: BOT });
    expect(result).toEqual({});
    expect(calls).toEqual([]);
    const same = await loadDirectReplyContext(liveConfig().bindings[0]!, parsedP2p({ parentId: P2P_CURRENT }), {
      fetchImpl,
      botOpenId: BOT,
    });
    expect(same).toEqual({});
    expect(calls).toEqual([]);
  });

  it("uses a role marker and redacts raw ids when the parent has no display name", async () => {
    const { fetchImpl } = directReplyFetch({
      getBody: {
        code: 0,
        data: {
          items: [
            messageItem({
              messageId: PARENT,
              text: `去看 ${SENDER}`,
              senderId: BOT,
              senderType: "app",
            }),
          ],
        },
      },
    });
    const result = await loadDirectReplyContext(liveConfig().bindings[0]!, parsedP2p({ parentId: PARENT }), {
      fetchImpl,
      botOpenId: BOT,
    });
    expect(result.replied_to).toEqual({ speaker: "机器人", text: "去看 [id]" });
    expect(JSON.stringify(result)).not.toContain(SENDER);
    expect(JSON.stringify(result)).not.toContain(PARENT);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });
});
