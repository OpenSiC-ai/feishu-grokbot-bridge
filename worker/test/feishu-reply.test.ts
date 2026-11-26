import { describe, expect, it, vi } from "vitest";
import type { RelayConfig } from "../src/config";
import { sendFeishuTextReply } from "../src/feishu/reply";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { RelayContext } from "../src/types";

const APP = "cli_vitestnotarealapp";
const SECRET = "vitest-app-secret-value";
const TOKEN = "t-vitest-token";
const MESSAGE = "om_vitestreply0001";

function ctx(overrides?: Partial<RelayContext>): RelayContext {
  return {
    capabilityToken: "rcap_unit_capability_token_value",
    correlationId: "corr-unit",
    bindingId: "pilot-jiang-sicheng",
    feishuAppId: APP,
    chatId: "oc_should_not_be_sent",
    chatKind: "p2p",
    messageId: MESSAGE,
    senderOpenId: "ou_should_not_be_sent",
    userText: "inbound",
    createdAtMs: 1,
    expiresAtMs: 10_000_000_000,
    mentionedBot: false,
    ...overrides,
  };
}

function binding(overrides?: Partial<RelayConfig["bindings"][number]>) {
  return {
    bindingId: "pilot-jiang-sicheng",
    feishuAppId: APP,
    feishuAppSecret: SECRET,
    feishuDomain: "https://open.feishu.cn",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("sendFeishuTextReply", () => {
  it("does not call fetch when egress is off", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network");
    });
    const result = await sendFeishuTextReply(binding(), ctx(), "hello", {
      egressLive: false,
      fetchImpl,
    });
    expect(result).toMatchObject({ ok: true, dryRun: true, suppressed: "feishu_egress_disabled" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fail-closes incomplete or non-allowlisted config before fetch", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}));
    const cases = [
      binding({ feishuAppSecret: undefined }),
      binding({ feishuAppId: "pilot-feishu-app-placeholder" }),
      binding({ feishuDomain: "https://evil.example" }),
      binding({ feishuDomain: "http://169.254.169.254" }),
    ];
    for (const item of cases) {
      const result = await sendFeishuTextReply(item, ctx(), "hello", { egressLive: true, liveUntilMs: 4_102_444_800_000, fetchImpl });
      expect(result.error).toBe("feishu_egress_not_configured");
    }
    const badTarget = await sendFeishuTextReply(binding(), ctx({ messageId: "pilot_syn_not_feishu" }), "hello", {
      egressLive: true, liveUntilMs: 4_102_444_800_000,
      fetchImpl,
    });
    expect(badTarget.error).toBe("feishu_reply_target_invalid");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("replies only to the stored message id and does not echo secrets", async () => {
    const calls: Array<{ url: string; body: string; authorization: string }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = String(init?.body ?? "");
      calls.push({ url, body, authorization: String(new Headers(init?.headers).get("authorization") ?? "") });
      if (url.endsWith("/tenant_access_token/internal")) {
        expect(body).toContain(SECRET);
        return jsonResponse({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
      }
      return jsonResponse({
        code: 99991663,
        msg: `leaked ${TOKEN} ${SECRET} hello-secret-text`,
        data: { chat_id: "oc_should_not_be_sent" },
      });
    });
    const result = await sendFeishuTextReply(binding(), ctx(), "hello-secret-text", {
      egressLive: true, liveUntilMs: 4_102_444_800_000,
      fetchImpl,
    });
    expect(result).toEqual({ ok: false, dryRun: false, error: "feishu_api_error" });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain("hello-secret-text");
    expect(calls[1]?.url).toBe(`https://open.feishu.cn/open-apis/im/v1/messages/${MESSAGE}/reply`);
    expect(calls[1]?.authorization).toBe(`Bearer ${TOKEN}`);
    const reply = JSON.parse(calls[1]!.body) as { msg_type: string; content: string; uuid: string; chat_id?: string };
    expect(reply.msg_type).toBe("text");
    expect(JSON.parse(reply.content)).toEqual({ text: "hello-secret-text" });
    expect(reply.uuid).toHaveLength(50);
    expect(reply).not.toHaveProperty("chat_id");
    expect(calls[1]?.body).not.toContain("oc_should_not_be_sent");
    expect(calls[1]?.body).not.toContain("ou_should_not_be_sent");
  });

  it("sends one reply then a 429 does not call the API twice in the same attempt", async () => {
    let replies = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: TOKEN });
      }
      replies += 1;
      return jsonResponse({ code: 99991400, msg: "rate limit" }, 429);
    });
    const result = await sendFeishuTextReply(binding(), ctx(), "hi", { egressLive: true, liveUntilMs: 4_102_444_800_000, fetchImpl });
    expect(result.error).toBe("feishu_rate_limited");
    expect(replies).toBe(1);
    expect(JSON.stringify(result)).not.toContain("rate limit");
  });

  it("treats a reply timeout as unknown and does not retry inside the call", async () => {
    let replies = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: TOKEN });
      }
      replies += 1;
      await new Promise<void>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
      return jsonResponse({});
    });
    const result = await sendFeishuTextReply(binding(), ctx(), "hi", {
      egressLive: true, liveUntilMs: 4_102_444_800_000,
      fetchImpl,
      replyTimeoutMs: 20,
    });
    expect(result).toMatchObject({ ok: false, error: "feishu_reply_unknown", outcome: "unknown" });
    expect(replies).toBe(1);
  });
});

function liveConfig(): RelayConfig {
  return {
    masterDryRun: false,
    grokDispatchLive: false,
    feishuEgressLive: true,
    mcpHttpBearer: "test-mcp-bearer-secret-32chars",
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 1_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: 4_102_444_800_000,
    bindings: [binding()],
  };
}

describe("reply orchestrator gates", () => {
  it("rejects an expired capability and a cross-binding app id without fetch", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({}));
    const store = new MemoryRelayStore();
    let now = 1_000;
    const orch = new RelayOrchestrator({ config: liveConfig(), store, fetchImpl, now: () => now });
    await store.putContext(ctx({ createdAtMs: now, expiresAtMs: now + 1_000 }));
    now = 3_000;
    const expired = await orch.completeFeishuReply({ capabilityToken: ctx().capabilityToken, text: "late" });
    expect(expired.error).toBe("invalid_or_expired_capability");

    now = 1_000;
    await store.putContext(ctx({ capabilityToken: "rcap_other", expiresAtMs: 10_000 }));
    const mismatched = new RelayOrchestrator({
      config: {
        ...liveConfig(),
        bindings: [binding({ feishuAppId: "cli_otherapp1234" })],
      },
      store,
      fetchImpl,
      now: () => now,
    });
    const cross = await mismatched.completeFeishuReply({ capabilityToken: "rcap_other", text: "nope" });
    expect(cross.error).toBe("tenant_mismatch");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not send a second reply after an unknown result", async () => {
    let replies = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/tenant_access_token/internal")) return jsonResponse({ code: 0, tenant_access_token: TOKEN });
      replies += 1;
      throw Object.assign(new Error("socket hang up"), { name: "AbortError" });
    });
    const store = new MemoryRelayStore();
    const config = liveConfig();
    config.capabilityTtlMs = 60_000;
    const orch = new RelayOrchestrator({ config, store, fetchImpl, now: () => 5_000 });
    await store.putContext(ctx({ expiresAtMs: 60_000 }));
    const first = await orch.completeFeishuReply({ capabilityToken: ctx().capabilityToken, text: "hi" });
    const second = await orch.completeFeishuReply({ capabilityToken: ctx().capabilityToken, text: "hi again" });
    expect(first.error).toBe("feishu_reply_unknown");
    expect(second).toMatchObject({ ok: false, error: "feishu_reply_unknown", duplicate: true });
    expect(replies).toBe(1);
  });
});
