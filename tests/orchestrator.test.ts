import { describe, expect, it, vi } from "vitest";
import { RelayOrchestrator } from "../src/relay/orchestrator.js";
import { MemoryRelayStore } from "../src/store/memory-store.js";
import { loadTestConfig } from "./helpers.js";

const appId = "pilot-feishu-app-placeholder";

const sampleMessage = () => ({
  messageId: "om_test_1",
  chatId: "oc_test",
  chatKind: "p2p" as const,
  senderOpenId: "ou_sender",
  text: "ping",
  mentionedBot: false,
});

describe("RelayOrchestrator", () => {
  it("dispatches once and dedupes inbound", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const config = loadTestConfig({
      RELAY_DRY_RUN: "false",
      RELAY_GROK_DISPATCH_LIVE: "true",
      PILOT_GROK_WEBHOOK_URL: "https://example.test/grok-webhook",
      PILOT_GROK_WEBHOOK_BEARER: "test-bearer",
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config, store, fetchImpl: fetchMock });

    const first = await orch.handleFeishuMessage(appId, sampleMessage());
    const second = await orch.handleFeishuMessage(appId, sampleMessage());

    expect(first.action).toBe("dispatched");
    expect(second.action).toBe("duplicate");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({ Authorization: "Bearer test-bearer" });
    const body = JSON.parse(String(init.body));
    expect(body.relay_capability).toMatch(/^rcap_/);
  });

  it("allows only one successful reply per capability", async () => {
    const config = loadTestConfig();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config, store });

    const d = await orch.handleFeishuMessage(appId, { ...sampleMessage(), messageId: "om_reply" });
    const token = d.relayCapability!;
    const a = await orch.completeFeishuReply({ capabilityToken: token, text: "pong" });
    const b = await orch.completeFeishuReply({
      capabilityToken: token,
      text: "other",
      idempotencyKey: "different-ignored",
    });

    expect(a.ok).toBe(true);
    expect(b.duplicate).toBe(true);
  });

  it("rejects expired capability", async () => {
    const config = loadTestConfig({ RELAY_CAPABILITY_TTL_MS: "1" });
    const store = new MemoryRelayStore();
    let clock = 1_000;
    const orch = new RelayOrchestrator({ config, store, now: () => clock });
    await orch.handleFeishuMessage(appId, { ...sampleMessage(), messageId: "om_exp" });
    clock = 5_000;
    const token = store.latestCapabilityTokenForTests()!;
    const res = await orch.completeFeishuReply({ capabilityToken: token, text: "late" });
    expect(res.ok).toBe(false);
  });
});