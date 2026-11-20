import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { RelayOrchestrator } from "../src/relay/orchestrator.js";
import { MemoryRelayStore } from "../src/store/memory-store.js";
import type { ParsedFeishuMessage } from "../src/feishu/message-parse.js";

const appId = "pilot-feishu-app-placeholder";

const sampleMessage = (): ParsedFeishuMessage => ({
  messageId: "om_test_1",
  chatId: "oc_test",
  chatKind: "p2p",
  senderOpenId: "ou_sender",
  text: "ping",
  mentionedBot: false,
});

describe("RelayOrchestrator", () => {
  it("dispatches once and dedupes inbound", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const config = loadConfig({
      RELAY_DRY_RUN: "false",
      PILOT_FEISHU_APP_ID: appId,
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
    expect(init.headers).toMatchObject({
      Authorization: "Bearer test-bearer",
    });
    const body = JSON.parse(String(init.body));
    expect(body.event).toBe("feishu.message");
    expect(body.relay_capability).toMatch(/^rcap_/);
  });

  it("replies via capability without duplicate sends", async () => {
    const config = loadConfig({ RELAY_DRY_RUN: "true", PILOT_FEISHU_APP_ID: appId });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config, store });

    await orch.handleFeishuMessage(appId, {
      ...sampleMessage(),
      messageId: "om_reply",
    });

    const token = store.latestCapabilityTokenForTests();
    expect(token).toBeDefined();
    const a = await orch.completeFeishuReply({
      capabilityToken: token!,
      text: "pong",
      idempotencyKey: "turn-1",
    });
    const b = await orch.completeFeishuReply({
      capabilityToken: token,
      text: "pong",
      idempotencyKey: "turn-1",
    });

    expect(a.ok).toBe(true);
    expect(a.dryRun).toBe(true);
    expect(b.duplicate).toBe(true);
  });

  it("rejects expired capability", async () => {
    const config = loadConfig({
      RELAY_DRY_RUN: "true",
      PILOT_FEISHU_APP_ID: appId,
      RELAY_CAPABILITY_TTL_MS: "1",
    });
    const store = new MemoryRelayStore();
    let clock = 1_000;
    const orch = new RelayOrchestrator({
      config,
      store,
      now: () => clock,
    });
    await orch.handleFeishuMessage(appId, { ...sampleMessage(), messageId: "om_exp" });
    clock = 5_000;
    const token = store.latestCapabilityTokenForTests();
    expect(token).toBeDefined();
    const res = await orch.completeFeishuReply({ capabilityToken: token!, text: "late" });
    expect(res.ok).toBe(false);
  });
});