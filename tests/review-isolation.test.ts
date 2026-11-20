import { describe, expect, it } from "vitest";
import { RelayOrchestrator } from "../src/relay/orchestrator.js";
import { MemoryRelayStore } from "../src/store/memory-store.js";
import { loadTestConfig } from "./helpers.js";

describe("reply isolation", () => {
  it("rejects capability when binding feishu app mismatches context", async () => {
    const config = loadTestConfig();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config, store });
    const appId = config.bindings[0]!.feishuAppId;

    const dispatch = await orch.handleFeishuMessage(appId, {
      messageId: "om_iso",
      chatId: "oc_iso",
      chatKind: "p2p",
      senderOpenId: "ou_iso",
      text: "hi",
      mentionedBot: false,
    });
    const token = dispatch.relayCapability!;
    const ctx = store.getContext(token, Date.now())!;
    ctx.feishuAppId = "other-app";
    store.putContext(ctx);

    const res = await orch.completeFeishuReply({ capabilityToken: token, text: "nope" });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("tenant_mismatch");
  });
});