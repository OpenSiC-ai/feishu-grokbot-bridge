import { describe, expect, it, vi } from "vitest";
import type { RelayConfig } from "../src/config";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";

const config: RelayConfig = {
  masterDryRun: false,
  grokDispatchLive: true,
  feishuEgressLive: false,
  mcpHttpBearer: "test-mcp-bearer-secret-32chars",
  enablePilotSyntheticIngress: false,
  capabilityTtlMs: 900_000,
  dedupTtlMs: 86_400_000,
  liveUntilMs: 4_102_444_800_000,
  bindings: [
    {
      bindingId: "pilot-jiang-sicheng",
      grokBotId: "3d97dad9-8a42-4cce-8c47-45d2bb72906d",
      feishuAppId: "pilot-feishu-app-placeholder",
      feishuDomain: "https://open.feishu.cn",
      grokWebhookUrl: "https://example.test/grok",
      grokWebhookBearer: "secret",
    },
  ],
};

describe("worker orchestrator", () => {
  it("dispatches once with capability and correlation", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config, store, fetchImpl: fetchMock });
    const msg = {
      messageId: "pilot_syn_m1",
      chatId: "oc_pilot_syn_c",
      chatKind: "p2p" as const,
      senderOpenId: "ou_pilot_syn_u",
      text: "ping",
      mentionedBot: false,
    };
    const first = await orch.handleFeishuMessage(config.bindings[0]!.feishuAppId, msg);
    const second = await orch.handleFeishuMessage(config.bindings[0]!.feishuAppId, msg);
    expect(first.action).toBe("dispatched");
    expect(first.relayCapability).toMatch(/^rcap_/);
    expect(first.correlationId).toBeTruthy();
    expect(second.action).toBe("duplicate");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("mcp reply path suppresses Feishu egress", async () => {
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: { ...config, masterDryRun: true }, store });
    const dispatched = await orch.handleFeishuMessage(config.bindings[0]!.feishuAppId, {
      messageId: "pilot_syn_r1",
      chatId: "oc_pilot_syn_c",
      chatKind: "p2p",
      senderOpenId: "ou_pilot_syn_u",
      text: "hi",
      mentionedBot: false,
    });
    const reply = await orch.completeFeishuReply({
      capabilityToken: dispatched.relayCapability!,
      text: "pong",
    });
    expect(reply.ok).toBe(true);
    expect(reply.suppressed).toBe("feishu_egress_disabled");
  });
});