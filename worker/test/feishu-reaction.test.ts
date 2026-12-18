import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { RelayConfig } from "../src/config";
import { addThinkingReaction, deleteMessageReaction, RECEIPT_EMOJI_TYPE } from "../src/feishu/reaction";
import { readSkipReplyArgs } from "../src/mcp/create-mcp-server";
import { SILENCE_NOTICE_MS, TIMEOUT_NOTICE_TEXT, WAKE_NOTICE_TEXT } from "../src/relay/status-notice";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { ParsedFeishuMessage } from "../src/types";

const APP = "cli_vitestnotarealapp";
const SECRET = "vitest-app-secret-value";
const TOKEN = "t-vitest-token";
const INBOUND = "om_inboundmessage01";
const REACTION = "react_thinking_01";
const PLACEHOLDER = "已收到，正在思考";

function config(egress = true): RelayConfig {
  return {
    masterDryRun: !egress,
    grokDispatchLive: true,
    feishuEgressLive: egress,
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
        grokWebhookUrl: "https://grok.example/routine",
        grokWebhookBearer: "whsec_vitest_only",
      },
    ],
  };
}

function message(): ParsedFeishuMessage {
  return {
    messageId: INBOUND,
    chatId: "oc_should_not_leak",
    chatKind: "p2p",
    senderOpenId: "ou_should_not_leak",
    text: "今天的进度",
    mentionedBot: false,
  };
}

type Call = { url: string; method: string; body: string; authorization: string };

function installFetch(options?: { reactionCode?: number; replyCode?: number; grokStatus?: number }) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = String(init?.body ?? "");
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    calls.push({ url, method, body, authorization });
    if (url.includes("grok.example")) return new Response("ok", { status: options?.grokStatus ?? 200 });
    if (url.includes("tenant_access_token")) {
      return Response.json({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
    }
    if (url.includes("/reactions")) {
      if (method === "DELETE") return Response.json({ code: 0, msg: "success", data: {} });
      const code = options?.reactionCode ?? 0;
      if (code !== 0) return Response.json({ code, msg: "no permission" });
      return Response.json({ code: 0, msg: "success", data: { reaction_id: REACTION } });
    }
    const replyCode = options?.replyCode ?? 0;
    if (replyCode !== 0) return Response.json({ code: replyCode, msg: "reply failed" });
    return Response.json({ code: 0, data: { message_id: "om_answermessage1" } });
  });
  return { calls, fetchImpl };
}

function reactionPosts(calls: Call[]): Call[] {
  return calls.filter((call) => call.method === "POST" && call.url.includes("/reactions") && !call.url.includes("/reactions/"));
}

function replyPosts(calls: Call[]): Call[] {
  return calls.filter((call) => call.method === "POST" && call.url.includes("/reply"));
}

function replyText(call: Call): string {
  const body = JSON.parse(call.body) as { content?: string; uuid?: string };
  const content = JSON.parse(body.content ?? "{}") as { text?: string };
  return content.text ?? "";
}

describe("receipt reaction", () => {
  it("adds Status_PrivateMessage before dispatch returns and does not block on it", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: Call[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = String(init?.body ?? "");
      calls.push({ url, method, body, authorization: "" });
      if (url.includes("/reactions")) await gate;
      if (url.includes("grok.example")) return new Response("ok", { status: 200 });
      if (url.includes("tenant_access_token")) {
        return Response.json({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
      }
      return Response.json({ code: 0, data: { reaction_id: REACTION } });
    });
    const tasks: Promise<unknown>[] = [];
    let settled = false;
    const orch = new RelayOrchestrator({
      config: config(),
      store: new MemoryRelayStore(),
      fetchImpl,
      now: () => 5_000,
      defer: (task) => {
        tasks.push(task.then(() => {
          settled = true;
        }));
      },
    });
    const started = Date.now();
    const result = await orch.handleFeishuMessage(APP, message());
    expect(Date.now() - started).toBeLessThan(500);
    expect(result.action).toBe("dispatched");
    expect(settled).toBe(false);
    release();
    await Promise.all(tasks);
    expect(settled).toBe(true);
    const reaction = reactionPosts(calls)[0];
    expect(reaction?.url).toBe(`https://open.feishu.cn/open-apis/im/v1/messages/${INBOUND}/reactions`);
    expect(JSON.parse(reaction!.body)).toEqual({ reaction_type: { emoji_type: RECEIPT_EMOJI_TYPE } });
    expect(JSON.stringify(calls)).not.toContain(PLACEHOLDER);
    expect(replyPosts(calls)).toHaveLength(0);
  });

  it("deletes the reaction after one new reply and does not send the reply twice", async () => {
    const { calls, fetchImpl } = installFetch();
    const store = new MemoryRelayStore();
    await store.appendTurn("pilot-jiang-sicheng", "oc_should_not_leak", "ou_should_not_leak", undefined, {
      role: "user",
      text: "上一句",
    });
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });
    const inbound = await orch.handleFeishuMessage(APP, message());
    const saved = await store.getContext(inbound.relayCapability!, 5_000);
    expect(saved?.reactionState).toBe("added");
    expect(saved?.reactionId).toBe(REACTION);
    expect(saved?.reactionMessageId).toBe(INBOUND);
    const raw = calls.find((call) => call.url.includes("grok.example"))?.body ?? "";
    expect(raw.indexOf(`"relay_capability":"${inbound.relayCapability}"`)).toBeLessThan(raw.indexOf('"prior_turns"'));
    expect(raw.indexOf(`"correlation_id":"${inbound.correlationId}"`)).toBeLessThan(raw.indexOf('"prior_turns"'));
    const answer = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "正式答案" });
    expect(answer.ok).toBe(true);
    expect(replyPosts(calls)).toHaveLength(1);
    expect(JSON.parse(JSON.parse(replyPosts(calls)[0]!.body).content)).toEqual({ text: "正式答案" });
    const deleted = calls.filter((call) => call.method === "DELETE");
    expect(deleted).toHaveLength(1);
    expect(deleted[0]?.url).toBe(
      `https://open.feishu.cn/open-apis/im/v1/messages/${INBOUND}/reactions/${REACTION}`
    );
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(0);
    expect(JSON.stringify(calls)).not.toContain(PLACEHOLDER);
    expect(JSON.stringify(calls)).not.toContain(TIMEOUT_NOTICE_TEXT);
    expect(JSON.stringify(calls)).not.toContain(WAKE_NOTICE_TEXT);
    expect(JSON.stringify(calls)).not.toContain("CrossMark");
    const cleared = await store.getContext(inbound.relayCapability!, 5_000);
    expect(cleared?.reactionState).toBe("cleared");
    const again = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "再试一次" });
    expect(again.duplicate).toBe(true);
    expect(replyPosts(calls)).toHaveLength(1);
  });

  it("still sends the answer when adding the reaction is denied", async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
      logs.push(String(line));
    });
    const { calls, fetchImpl } = installFetch({ reactionCode: 99991663 });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });
    const inbound = await orch.handleFeishuMessage(APP, message());
    expect(inbound.action).toBe("dispatched");
    const saved = await store.getContext(inbound.relayCapability!, 5_000);
    expect(saved?.reactionState).toBe("failed");
    expect(saved?.reactionError).toBe("permission_denied");
    const answer = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "正式答案" });
    expect(answer.ok).toBe(true);
    expect(replyPosts(calls)).toHaveLength(1);
    expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0);
    expect(JSON.stringify(calls)).not.toContain(PLACEHOLDER);
    expect(logs.join("\n")).toContain("permission_denied");
    expect(logs.join("\n")).toContain("99991663");
    expect(logs.join("\n")).not.toContain(TOKEN);
    expect(logs.join("\n")).not.toContain(SECRET);
    spy.mockRestore();
  });

  it("removes the reaction when the formal reply fails", async () => {
    const { calls, fetchImpl } = installFetch({ replyCode: 230001 });
    const orch = new RelayOrchestrator({ config: config(), store: new MemoryRelayStore(), fetchImpl, now: () => 5_000 });
    const inbound = await orch.handleFeishuMessage(APP, message());
    const answer = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "正式答案" });
    expect(answer.ok).toBe(false);
    expect(replyPosts(calls)).toHaveLength(1);
    expect(replyText(replyPosts(calls)[0]!)).toBe("正式答案");
    expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
    expect(JSON.stringify(calls)).not.toContain(PLACEHOLDER);
    expect(JSON.stringify(calls)).not.toContain(TIMEOUT_NOTICE_TEXT);
    expect(JSON.stringify(calls)).not.toContain(WAKE_NOTICE_TEXT);
    expect(JSON.stringify(calls)).not.toContain("CrossMark");
  });

  it("quotes a resend sentence when dispatch fails and does not send the slow-reply sentence", async () => {
    const { calls, fetchImpl } = installFetch({ grokStatus: 500 });
    const orch = new RelayOrchestrator({ config: config(), store: new MemoryRelayStore(), fetchImpl, now: () => 5_000 });
    const inbound = await orch.handleFeishuMessage(APP, message());
    expect(inbound.action).toBe("failed");
    expect(replyPosts(calls)).toHaveLength(1);
    expect(replyText(replyPosts(calls)[0]!)).toBe(WAKE_NOTICE_TEXT);
    expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
    const deletedAt = calls.findIndex((call) => call.method === "DELETE");
    const repliedAt = calls.findIndex((call) => call.method === "POST" && call.url.includes("/reply"));
    expect(deletedAt).toBeGreaterThan(-1);
    expect(deletedAt).toBeLessThan(repliedAt);
    expect(JSON.stringify(calls)).not.toContain(TIMEOUT_NOTICE_TEXT);
    expect(JSON.stringify(calls)).not.toContain(PLACEHOLDER);
    expect(JSON.stringify(calls)).not.toContain("CrossMark");
  });

  it("still replies when a leftover live-until deadline has passed", async () => {
    const { calls, fetchImpl } = installFetch();
    let now = 5_000;
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({
      config: { ...config(), liveUntilMs: 10_000 },
      store,
      fetchImpl,
      now: () => now,
    });
    const inbound = await orch.handleFeishuMessage(APP, message());
    expect(inbound.action).toBe("dispatched");
    now = 10_000;
    const answer = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "正式答案" });
    expect(answer.ok).toBe(true);
    expect(answer.error).toBeUndefined();
    expect(replyPosts(calls)).toHaveLength(1);
    expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
    expect(JSON.stringify(calls)).not.toContain(PLACEHOLDER);
  });

  it("makes no feishu fetch when egress is off", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("grok.example")) return new Response("ok", { status: 200 });
      throw new Error("feishu fetch");
    });
    const orch = new RelayOrchestrator({
      config: config(false),
      store: new MemoryRelayStore(),
      fetchImpl,
      now: () => 5_000,
    });
    const inbound = await orch.handleFeishuMessage(APP, message());
    const answer = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "正式答案" });
    expect(answer).toMatchObject({ ok: true, dryRun: true });
    expect(fetchImpl.mock.calls.every((call) => String(call[0]).includes("grok.example"))).toBe(true);
  });
});

const OFFICIAL_REACTION_ID = "ZCaCIjUBVVWSrm5L-3ZTwsNa8dHVplEzzSfJVUVLMLcS_";
const LONG_REACTION_ID = `ZCaCIjUBVVWSrm5L-3ZTw${"a".repeat(140)}sNa8dHVplEzzSfJVUVLMLcS_`;
const EXTRA_REACTION_ID = "ZCaCIjUBVVWSrm5L-3ZTw.sNa8+dHVp=EzzSfJVUVLMLcS_";

function reactionBinding() {
  return config().bindings[0]!;
}

function reactionDeps(fetchImpl: typeof fetch) {
  return {
    egressLive: true,
    liveUntilMs: 4_102_444_800_000,
    fetchImpl,
  };
}

function fetchReactionData(data: unknown) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("tenant_access_token")) {
      return Response.json({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
    }
    return Response.json({ code: 0, msg: "success", data });
  });
}

describe("reaction id parsing", () => {
  it("keeps the official reaction_id shape", async () => {
    expect(OFFICIAL_REACTION_ID.length).toBeGreaterThan(20);
    const added = await addThinkingReaction(
      reactionBinding(),
      INBOUND,
      reactionDeps(fetchReactionData({
        reaction_id: OFFICIAL_REACTION_ID,
        operator: { operator_id: "ou_ff0b7ba35fb67dfc", operator_type: "app" },
        action_time: "1663054162546",
        reaction_type: { emoji_type: RECEIPT_EMOJI_TYPE },
      }))
    );
    expect(added).toMatchObject({ ok: true, reactionId: OFFICIAL_REACTION_ID });
  });

  it("stringifies a numeric reaction_id", async () => {
    const added = await addThinkingReaction(
      reactionBinding(),
      INBOUND,
      reactionDeps(fetchReactionData({ reaction_id: 1663054162546 }))
    );
    expect(added.reactionId).toBe("1663054162546");
  });

  it("keeps an id longer than 128 characters", async () => {
    expect(LONG_REACTION_ID.length).toBeGreaterThan(128);
    const added = await addThinkingReaction(
      reactionBinding(),
      INBOUND,
      reactionDeps(fetchReactionData({ reaction_id: LONG_REACTION_ID }))
    );
    expect(added.reactionId).toBe(LONG_REACTION_ID);
  });

  it("keeps documented extra characters and encodes them on delete", async () => {
    const added = await addThinkingReaction(
      reactionBinding(),
      INBOUND,
      reactionDeps(fetchReactionData({ reaction_id: EXTRA_REACTION_ID }))
    );
    expect(added.reactionId).toBe(EXTRA_REACTION_ID);
    let deleted = "";
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.includes("tenant_access_token")) deleted = url;
      if (url.includes("tenant_access_token")) {
        return Response.json({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
      }
      return Response.json({ code: 0, data: {} });
    });
    const removed = await deleteMessageReaction(reactionBinding(), INBOUND, EXTRA_REACTION_ID, reactionDeps(fetchImpl));
    expect(removed.ok).toBe(true);
    expect(deleted).toBe(
      `https://open.feishu.cn/open-apis/im/v1/messages/${INBOUND}/reactions/${encodeURIComponent(EXTRA_REACTION_ID)}`
    );
  });

  it("reads nested and stringified reaction ids", async () => {
    const nested = await addThinkingReaction(
      reactionBinding(),
      INBOUND,
      reactionDeps(fetchReactionData({ message_reaction: { reaction_id: OFFICIAL_REACTION_ID } }))
    );
    expect(nested.reactionId).toBe(OFFICIAL_REACTION_ID);
    const camel = await addThinkingReaction(
      reactionBinding(),
      INBOUND,
      reactionDeps(fetchReactionData({ reactionId: OFFICIAL_REACTION_ID }))
    );
    expect(camel.reactionId).toBe(OFFICIAL_REACTION_ID);
    const packed = await addThinkingReaction(
      reactionBinding(),
      INBOUND,
      reactionDeps(fetchReactionData(JSON.stringify({ reaction_id: OFFICIAL_REACTION_ID })))
    );
    expect(packed.reactionId).toBe(OFFICIAL_REACTION_ID);
  });

  it("logs only redacted id diagnostics when the id is still missing", async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
      logs.push(String(line));
    });
    const operatorId = "ou_shouldnotappear0001";
    const calls: Call[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = String(init?.body ?? "");
      calls.push({ url, method, body, authorization: "" });
      if (url.includes("grok.example")) return new Response("ok", { status: 200 });
      if (url.includes("tenant_access_token")) {
        return Response.json({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
      }
      if (method === "POST" && url.includes("/reactions")) {
        return Response.json({
          code: 0,
          msg: "success",
          data: {
            operator: { operator_id: operatorId, operator_type: "app" },
            action_time: "1663054162546",
            reaction_type: { emoji_type: RECEIPT_EMOJI_TYPE },
          },
        });
      }
      return Response.json({ code: 0, data: { message_id: "om_answermessage1" } });
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });
    const inbound = await orch.handleFeishuMessage(APP, message());
    const saved = await store.getContext(inbound.relayCapability!, 5_000);
    expect(saved?.reactionState).toBe("uncertain");
    expect(saved?.reactionError).toBe("reaction_id_missing");
    expect(saved?.reactionId).toBeUndefined();
    const answer = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "正式答案" });
    expect(answer.ok).toBe(true);
    expect(replyPosts(calls)).toHaveLength(1);
    expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0);
    expect(JSON.stringify(calls)).not.toContain(PLACEHOLDER);
    const logged = logs.join("\n");
    expect(logged).toContain("reaction_id_missing");
    expect(logged).toContain("\"reaction_id_length\":0");
    expect(logged).toContain("\"reaction_id_type\":\"missing\"");
    expect(logged).toContain("\"reaction_id_has_non_safe_charset\":false");
    expect(logged).toContain("action_time");
    expect(logged).toContain("operator");
    expect(logged).not.toContain(operatorId);
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain(SECRET);
    spy.mockRestore();
  });

  it("stores a long official id and deletes it after the new reply", async () => {
    const calls: Call[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = String(init?.body ?? "");
      calls.push({ url, method, body, authorization: "" });
      if (url.includes("grok.example")) return new Response("ok", { status: 200 });
      if (url.includes("tenant_access_token")) {
        return Response.json({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
      }
      if (method === "DELETE") return Response.json({ code: 0, data: {} });
      if (url.includes("/reactions")) {
        return Response.json({
          code: 0,
          msg: "success",
          data: { reaction_id: LONG_REACTION_ID, reaction_type: { emoji_type: "Status_PrivateMessage" } },
        });
      }
      return Response.json({ code: 0, data: { message_id: "om_answermessage1" } });
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });
    const inbound = await orch.handleFeishuMessage(APP, message());
    expect((await store.getContext(inbound.relayCapability!, 5_000))?.reactionId).toBe(LONG_REACTION_ID);
    const answer = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "正式答案" });
    expect(answer.ok).toBe(true);
    expect(JSON.parse(JSON.parse(replyPosts(calls)[0]!.body).content)).toEqual({ text: "正式答案" });
    expect(reactionPosts(calls)[0]?.body).toContain("Status_PrivateMessage");
    expect(calls.some((call) => call.method === "DELETE" && call.url.endsWith(`/reactions/${encodeURIComponent(LONG_REACTION_ID)}`))).toBe(true);
    expect(JSON.stringify(calls)).not.toContain(PLACEHOLDER);
  });
});

describe("status quote replies", () => {
  it("rejects recipient ids on the skip tool", () => {
    expect(readSkipReplyArgs({ relay_capability: "rcap_ok", chat_id: "oc_nope" })).toEqual({
      ok: false,
      error: "unexpected_recipient_field",
    });
    expect(readSkipReplyArgs({ relay_capability: "  rcap_ok  " })).toEqual({ ok: true, capabilityToken: "rcap_ok" });
  });

  it("removes only the thinking emoji when the bot skips the turn", async () => {
    const { calls, fetchImpl } = installFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });
    const inbound = await orch.handleFeishuMessage(APP, message());
    const skipped = await orch.declineFeishuReply({ capabilityToken: inbound.relayCapability! });
    expect(skipped).toMatchObject({ ok: true, dryRun: false });
    expect(replyPosts(calls)).toHaveLength(0);
    expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
    expect((await store.getContext(inbound.relayCapability!, 5_000))?.turnOutcome).toBe("silent");
    const late = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "还是回一句" });
    expect(late).toEqual({ ok: false, error: "turn_declined" });
    expect(replyPosts(calls)).toHaveLength(0);
    expect(JSON.stringify(calls)).not.toContain(TIMEOUT_NOTICE_TEXT);
    expect(JSON.stringify(calls)).not.toContain(WAKE_NOTICE_TEXT);
    expect(JSON.stringify(calls)).not.toContain("CrossMark");
  });

  it("quotes the slow sentence once, then still sends a later formal reply", async () => {
    const { calls, fetchImpl } = installFetch();
    const store = new MemoryRelayStore();
    let now = 5_000;
    const orch = new RelayOrchestrator({
      config: { ...config(), capabilityTtlMs: 30 * 60 * 1000 },
      store,
      fetchImpl,
      now: () => now,
    });
    const inbound = await orch.handleFeishuMessage(APP, message());
    now = 5_000 + SILENCE_NOTICE_MS - 1;
    expect(await orch.sweepTimeoutNotices()).toMatchObject({ noticed: 0 });
    expect(replyPosts(calls)).toHaveLength(0);
    now = 5_000 + SILENCE_NOTICE_MS;
    expect(await orch.sweepTimeoutNotices()).toMatchObject({ noticed: 1 });
    expect(replyPosts(calls)).toHaveLength(1);
    expect(replyText(replyPosts(calls)[0]!)).toBe(TIMEOUT_NOTICE_TEXT);
    const deletedAt = calls.findIndex((call) => call.method === "DELETE");
    const repliedAt = calls.findIndex((call) => call.method === "POST" && call.url.includes("/reply"));
    expect(deletedAt).toBeGreaterThan(-1);
    expect(deletedAt).toBeLessThan(repliedAt);
    const held = await store.getContext(inbound.relayCapability!, now);
    expect(held?.replyCompleted).toBe(false);
    expect(held?.statusNotice).toBe("timeout");
    expect(await orch.sweepTimeoutNotices()).toMatchObject({ noticed: 0 });
    const answer = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "正式答案" });
    expect(answer.ok).toBe(true);
    expect(replyPosts(calls)).toHaveLength(2);
    expect(replyText(replyPosts(calls)[1]!)).toBe("正式答案");
    const uuids = replyPosts(calls).map((call) => (JSON.parse(call.body) as { uuid?: string }).uuid);
    expect(uuids[0]).toBeTruthy();
    expect(uuids[0]).not.toBe(uuids[1]);
    expect(JSON.stringify(calls)).not.toContain(WAKE_NOTICE_TEXT);
    expect(JSON.stringify(calls)).not.toContain("CrossMark");
  });

  it("does not quote the slow sentence after an explicit skip", async () => {
    const { calls, fetchImpl } = installFetch();
    let now = 5_000;
    const orch = new RelayOrchestrator({
      config: { ...config(), capabilityTtlMs: 30 * 60 * 1000 },
      store: new MemoryRelayStore(),
      fetchImpl,
      now: () => now,
    });
    const inbound = await orch.handleFeishuMessage(APP, message());
    await orch.declineFeishuReply({ capabilityToken: inbound.relayCapability! });
    now = 5_000 + SILENCE_NOTICE_MS;
    expect(await orch.sweepTimeoutNotices()).toMatchObject({ noticed: 0 });
    expect(replyPosts(calls)).toHaveLength(0);
  });

  it("sends the formal answer after a failed send without quoting either status sentence", async () => {
    let replies = 0;
    const calls: Call[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = String(init?.body ?? "");
      calls.push({ url, method, body, authorization: "" });
      if (url.includes("grok.example")) return new Response("ok", { status: 200 });
      if (url.includes("tenant_access_token")) {
        return Response.json({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
      }
      if (url.includes("/reactions")) {
        if (method === "DELETE") return Response.json({ code: 0, data: {} });
        return Response.json({ code: 0, data: { reaction_id: REACTION } });
      }
      replies += 1;
      if (replies === 1) return Response.json({ code: 230001, msg: "reply failed" });
      return Response.json({ code: 0, data: { message_id: "om_answermessage1" } });
    });
    const orch = new RelayOrchestrator({ config: config(), store: new MemoryRelayStore(), fetchImpl, now: () => 5_000 });
    const inbound = await orch.handleFeishuMessage(APP, message());
    const first = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "正式答案" });
    const second = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "正式答案" });
    expect(first.ok).toBe(false);
    expect(second.ok).toBe(true);
    expect(replyPosts(calls).map(replyText)).toEqual(["正式答案", "正式答案"]);
    expect(JSON.stringify(calls)).not.toContain(TIMEOUT_NOTICE_TEXT);
    expect(JSON.stringify(calls)).not.toContain(WAKE_NOTICE_TEXT);
  });

  it("declares a one-minute cron and no error emoji constant", () => {
    const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    expect(toml).toContain('"* * * * *"');
    expect(toml).toContain('"0 * * * *"');
    const reaction = readFileSync(new URL("../src/feishu/reaction.ts", import.meta.url), "utf8");
    expect(reaction).not.toContain("CrossMark");
    expect(reaction).not.toContain("FAILURE_EMOJI");
  });
});
