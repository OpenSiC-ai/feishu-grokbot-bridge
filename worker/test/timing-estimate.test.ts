import { describe, expect, it } from "vitest";
import type { RelayConfig } from "../src/config";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";

/**
 * NON-PRODUCTION: measures in-memory orchestrator on Node/Vitest, not Workers CPU limit.
 * Free Workers budget is 10ms CPU/request — treat these numbers as lower-bound hints only.
 */
describe("timing estimate (non-production)", () => {
  it("records avg ms for dry-run dispatch loop", async () => {
    const config: RelayConfig = {
      masterDryRun: true,
      grokDispatchLive: false,
      feishuEgressLive: false,
      mcpHttpBearer: "test-mcp-bearer-secret-32chars",
      enablePilotSyntheticIngress: false,
      capabilityTtlMs: 900_000,
      dedupTtlMs: 86_400_000,
      liveUntilMs: null,
      bindings: [
        {
          bindingId: "pilot-jiang-sicheng",
          feishuAppId: "pilot-feishu-app-placeholder",
          feishuDomain: "https://open.feishu.cn",
        },
      ],
    };
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config, store });
    const t0 = performance.now();
    for (let i = 0; i < 100; i++) {
      await orch.handleFeishuMessage("pilot-feishu-app-placeholder", {
        messageId: `pilot_syn_bench_${i}`,
        chatId: "oc_pilot_syn_c",
        chatKind: "p2p",
        senderOpenId: "ou_pilot_syn_u",
        text: "x",
        mentionedBot: false,
      });
    }
    const avg = (performance.now() - t0) / 100;
    console.log(`NON_PRODUCTION_AVG_MS_PER_HANDLE=${avg.toFixed(3)}`);
    expect(avg).toBeLessThan(50);
  });
});