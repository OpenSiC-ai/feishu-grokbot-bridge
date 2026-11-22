import { describe, expect, it, vi } from "vitest";
import type { RelayConfig } from "../src/config";
import { parseLiveUntil, liveWindowOpen } from "../src/lib/live-window";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { RelayContext } from "../src/types";

const UNTIL = 4_102_444_800_000;

function config(overrides?: Partial<RelayConfig>): RelayConfig {
  return {
    masterDryRun: false,
    grokDispatchLive: true,
    feishuEgressLive: true,
    mcpHttpBearer: "test-mcp-bearer-secret-32chars",
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 60_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: UNTIL,
    bindings: [
      {
        bindingId: "pilot-jiang-sicheng",
        grokBotId: "3d97dad9-8a42-4cce-8c47-45d2bb72906d",
        grokWebhookUrl: "https://grok.example/pilot",
        grokWebhookBearer: "whsec",
        feishuAppId: "cli_appaaaa",
        feishuAppSecret: "secret-value-xx",
        feishuDomain: "https://open.feishu.cn",
      },
    ],
    ...overrides,
  };
}

function ctx(now: number): RelayContext {
  return {
    capabilityToken: "rcap_window",
    bindingId: "pilot-jiang-sicheng",
    feishuAppId: "cli_appaaaa",
    chatId: "oc_chat",
    chatKind: "p2p",
    messageId: "om_windowmsg0001",
    senderOpenId: "ou_user",
    userText: "hi",
    createdAtMs: now,
    expiresAtMs: now + 60_000,
    mentionedBot: false,
  };
}

describe("live window", () => {
  it("rejects missing and illegal deadlines", () => {
    expect(parseLiveUntil(undefined)).toBeNull();
    expect(parseLiveUntil("")).toBeNull();
    expect(parseLiveUntil("true")).toBeNull();
    expect(parseLiveUntil("4102444800")).toBeNull();
    expect(parseLiveUntil("2026-11-22T14:53:05+08:00")).toBeNull();
    expect(liveWindowOpen(null, Date.now())).toBe(false);
    expect(liveWindowOpen(UNTIL, UNTIL)).toBe(false);
    expect(liveWindowOpen(UNTIL, UNTIL - 1)).toBe(true);
  });

  it("does not dispatch or fetch when the deadline is missing or past", async () => {
    for (const liveUntilMs of [null, 1_000]) {
      const fetchImpl = vi.fn(async () => new Response("ok", { status: 200 }));
      const orch = new RelayOrchestrator({
        config: config({ liveUntilMs }),
        store: new MemoryRelayStore(),
        fetchImpl,
        now: () => 5_000,
      });
      const result = await orch.handleFeishuMessage("cli_appaaaa", {
        messageId: "om_windowclosed1",
        chatId: "oc_chat",
        chatKind: "p2p",
        senderOpenId: "ou_user",
        text: String(UNTIL),
        mentionedBot: false,
      });
      expect(result).toMatchObject({ action: "skipped", detail: "live_window_closed" });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("stops before the Feishu reply when the clock crosses the deadline", async () => {
    let now = UNTIL - 5_000;
    const fetchImpl = vi.fn(async () => {
      throw new Error("fetch");
    });
    const store = new MemoryRelayStore();
    await store.putContext(ctx(now));
    const orch = new RelayOrchestrator({
      config: config(),
      store,
      fetchImpl,
      now: () => {
        const current = now;
        now = UNTIL + 1;
        return current;
      },
    });
    const result = await orch.completeFeishuReply({ capabilityToken: "rcap_window", text: "reply" });
    expect(result.error).toBe("live_window_closed");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps dry-run from fetching even when a deadline is open", async () => {
    const fetchImpl = vi.fn(async () => new Response("ok", { status: 200 }));
    const orch = new RelayOrchestrator({
      config: config({ masterDryRun: true, liveUntilMs: UNTIL }),
      store: new MemoryRelayStore(),
      fetchImpl,
      now: () => UNTIL - 1,
    });
    const result = await orch.handleFeishuMessage("cli_appaaaa", {
      messageId: "om_drywindow001",
      chatId: "oc_chat",
      chatKind: "p2p",
      senderOpenId: "ou_user",
      text: "dry",
      mentionedBot: false,
    });
    expect(result.action).toBe("dispatched");
    expect(result.detail).toBe("grok_dispatch_suppressed");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
