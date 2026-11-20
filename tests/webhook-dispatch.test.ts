import { describe, expect, it } from "vitest";
import { dispatchGrokRoutineWebhook } from "../src/grok/webhook-dispatch.js";
import type { BindingConfig } from "../src/config.js";

const binding: BindingConfig = {
  bindingId: "b1",
  feishuAppId: "app",
  feishuBotOpenId: "ou_bot",
  feishuVerificationToken: "vt",
  feishuDomain: "https://open.feishu.cn",
  grokWebhookUrl: "https://example.test/hook",
  grokWebhookBearer: "secret",
};

describe("dispatchGrokRoutineWebhook", () => {
  it("dry-run skips network", async () => {
    const res = await dispatchGrokRoutineWebhook(
      binding,
      {
        relay_version: "0.1",
        event: "feishu.message",
        binding_id: "b1",
        feishu: {
          app_id: "app",
          chat_id: "c",
          chat_kind: "p2p",
          message_id: "m",
          sender_open_id: "u",
          mentioned_bot: false,
        },
        message: { text: "x" },
        relay_capability: "rcap_x",
        correlation_id: "corr",
      },
      { dispatchLive: false }
    );
    expect(res.ok).toBe(true);
    expect(res.bodySnippet).toBe("grok_dispatch_suppressed");
  });
});