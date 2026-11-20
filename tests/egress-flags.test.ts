import { describe, expect, it, vi } from "vitest";
import { feishuEgressLive, grokDispatchLive } from "../src/lib/egress.js";
import { RelayOrchestrator } from "../src/relay/orchestrator.js";
import { MemoryRelayStore } from "../src/store/memory-store.js";
import { loadTestConfig } from "./helpers.js";

describe("egress flags", () => {
  it("master dry run forces both live flags off", () => {
    const config = loadTestConfig({
      RELAY_DRY_RUN: "true",
      RELAY_GROK_DISPATCH_LIVE: "true",
      RELAY_FEISHU_EGRESS_LIVE: "true",
    });
    expect(grokDispatchLive(config)).toBe(false);
    expect(feishuEgressLive(config)).toBe(false);
  });

  it("grok live without feishu when master off", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const config = loadTestConfig({
      RELAY_DRY_RUN: "false",
      RELAY_GROK_DISPATCH_LIVE: "true",
      RELAY_FEISHU_EGRESS_LIVE: "false",
      PILOT_GROK_WEBHOOK_URL: "https://example.test/grok",
      PILOT_GROK_WEBHOOK_BEARER: "bearer",
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config, store, fetchImpl: fetchMock });
  const appId = config.bindings[0]!.feishuAppId;

    const dispatch = await orch.handleFeishuMessage(appId, {
      messageId: "om_egress_1",
      chatId: "oc_t",
      chatKind: "p2p",
      senderOpenId: "ou_s",
      text: "hi",
      mentionedBot: false,
    });
    expect(dispatch.action).toBe("dispatched");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const token = dispatch.relayCapability!;
    const reply = await orch.completeFeishuReply({ capabilityToken: token, text: "pong" });
    expect(reply.ok).toBe(true);
    expect(reply.suppressed).toBe("feishu_egress_disabled");
  });
});