import { describe, expect, it, vi } from "vitest";
import type { RelayConfig } from "../src/config";
import { PLACEHOLDER_TEXT } from "../src/feishu/reply";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { ParsedFeishuMessage } from "../src/types";

const APP = "cli_vitestnotarealapp";
const SECRET = "vitest-app-secret-value";
const TOKEN = "t-vitest-token";
const INBOUND = "om_inboundmessage01";
const ACK = "om_ackplaceholder1";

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

function mockFeishu(editCode = 0) {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = String(init?.body ?? "");
    calls.push({ url, method, body });
    if (url.includes("grok.example")) return new Response("ok", { status: 200 });
    if (url.includes("tenant_access_token")) {
      return Response.json({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
    }
    if (method === "PUT") return Response.json({ code: editCode, msg: editCode === 230075 ? "expired" : "ok" });
    return Response.json({ code: 0, data: { message_id: ACK } });
  });
  return { calls, fetchImpl };
}

describe("thinking placeholder", () => {
  it("starts the ack before dispatch returns and does not block on it", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: Array<{ url: string; method: string; body: string }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = String(init?.body ?? "");
      calls.push({ url, method, body });
      if (url.includes("/reply")) await gate;
      if (url.includes("grok.example")) return new Response("ok", { status: 200 });
      if (url.includes("tenant_access_token")) {
        return Response.json({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
      }
      return Response.json({ code: 0, data: { message_id: ACK } });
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
    const reply = calls.find((call) => call.method === "POST" && call.url.includes("/reply"));
    expect(reply?.url).toBe(`https://open.feishu.cn/open-apis/im/v1/messages/${INBOUND}/reply`);
    expect(JSON.parse(JSON.parse(reply!.body).content)).toEqual({ text: PLACEHOLDER_TEXT });
    expect(reply?.body).not.toContain("oc_should_not_leak");
  });

  it("edits the ack message and does not post a second reply", async () => {
    const { calls, fetchImpl } = mockFeishu();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });
    const inbound = await orch.handleFeishuMessage(APP, message());
    const saved = await store.getContext(inbound.relayCapability!, 5_000);
    expect(saved?.placeholderState).toBe("sent");
    expect(saved?.placeholderMessageId).toBe(ACK);
    const answer = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "正式答案" });
    expect(answer.ok).toBe(true);
    const posts = calls.filter((call) => call.method === "POST" && call.url.includes("/reply"));
    const edits = calls.filter((call) => call.method === "PUT");
    expect(posts).toHaveLength(1);
    expect(edits).toHaveLength(1);
    expect(edits[0]?.url).toBe(`https://open.feishu.cn/open-apis/im/v1/messages/${ACK}`);
    expect(JSON.parse(JSON.parse(edits[0]!.body).content)).toEqual({ text: "正式答案" });
    expect(edits[0]?.body).not.toContain("chat_id");
  });

  it("keeps the ack when Feishu returns 230075 and does not send another message", async () => {
    const { calls, fetchImpl } = mockFeishu(230075);
    const orch = new RelayOrchestrator({
      config: config(),
      store: new MemoryRelayStore(),
      fetchImpl,
      now: () => 5_000,
    });
    const inbound = await orch.handleFeishuMessage(APP, message());
    const answer = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "正式答案" });
    expect(answer).toMatchObject({ ok: false, error: "feishu_edit_expired" });
    expect(calls.filter((call) => call.method === "POST" && call.url.includes("/reply"))).toHaveLength(1);
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
    const again = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability!, text: "再试一次" });
    expect(again.duplicate).toBe(true);
    expect(calls.filter((call) => call.method === "POST" && call.url.includes("/reply"))).toHaveLength(1);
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
