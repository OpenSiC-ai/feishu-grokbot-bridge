import { describe, expect, it, vi } from "vitest";
import type { RelayConfig } from "../src/config";
import {
  PRIOR_SUMMARY_MAX_CHARS,
  PRIOR_TURNS_MAX_CHARS,
  PRIOR_TURNS_MAX_COUNT,
  SKIP_IF_NO_REPLY,
  boundDispatchHistory,
  buildGrokDispatchBody,
} from "../src/grok/dispatch-body";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";

const CAPABILITY = "rcap_gate_must_stay_visible_0123456789";
const CORRELATION = "corr-gate-visible";

function body(priorTurns: string[]) {
  return buildGrokDispatchBody({
    capabilityToken: CAPABILITY,
    correlationId: CORRELATION,
    bindingId: "pilot-jiang-sicheng",
    grokBotId: "3d97dad9-8a42-4cce-8c47-45d2bb72906d",
    feishuAppId: "cli_vitestnotarealapp",
    chatId: "oc_chat",
    chatKind: "p2p",
    messageId: "om_currentmessage",
    senderOpenId: "ou_sender",
    mentionedBot: false,
    fromWhom: { openId: "ou_sender", isOwner: false },
    text: "这一轮",
    priorTurns,
  });
}

function assertGatesPrecedeHistory(raw: string) {
  const capabilityAt = raw.indexOf(`"relay_capability":"${CAPABILITY}"`);
  const correlationAt = raw.indexOf(`"correlation_id":"${CORRELATION}"`);
  const historyAt = raw.indexOf('"prior_turns"');
  expect(capabilityAt).toBeGreaterThanOrEqual(0);
  expect(correlationAt).toBeGreaterThanOrEqual(0);
  expect(capabilityAt).toBeLessThan(correlationAt);
  expect(historyAt).toBeGreaterThan(capabilityAt);
  expect(historyAt).toBeGreaterThan(correlationAt);
}

function assertSkipHint(raw: string) {
  const parsed = JSON.parse(raw) as {
    skip_if_no_reply: string;
    message: { text: string };
  };
  const keys = Object.keys(JSON.parse(raw) as Record<string, unknown>);
  expect(keys.slice(0, 2)).toEqual(["relay_capability", "correlation_id"]);
  expect(keys.indexOf("skip_if_no_reply")).toBe(keys.indexOf("event") + 1);
  expect(keys.indexOf("skip_if_no_reply")).toBeLessThan(keys.indexOf("message"));
  expect(parsed.skip_if_no_reply).toBe(SKIP_IF_NO_REPLY);
  expect(parsed.message.text).not.toContain(SKIP_IF_NO_REPLY);
  expect(raw.indexOf('"skip_if_no_reply"')).toBeGreaterThan(raw.indexOf(`"correlation_id":"${CORRELATION}"`));
  expect(raw.indexOf('"skip_if_no_reply"')).toBeLessThan(raw.indexOf('"message"'));
}

describe("dispatch body order and history budget", () => {
  it("puts gate fields before prior_turns in the serialized JSON", () => {
    const raw = JSON.stringify(body(["user:上一句", "assistant:上一答"]));
    assertGatesPrecedeHistory(raw);
    assertSkipHint(raw);
    expect(raw.indexOf('"binding_id"')).toBeLessThan(raw.indexOf('"prior_turns"'));
    expect(raw.indexOf('"skip_if_no_reply"')).toBeLessThan(raw.indexOf('"prior_turns"'));
    const parsed = JSON.parse(raw) as {
      skip_if_no_reply: string;
      message: { text: string; prior_turns: string[]; earlier_summary?: string };
    };
    expect(parsed.skip_if_no_reply).toBe(SKIP_IF_NO_REPLY);
    expect(parsed.message.text).toBe("这一轮");
    expect(parsed.message.prior_turns).toEqual(["user:上一句", "assistant:上一答"]);
    expect(parsed.message.earlier_summary).toBeUndefined();
    expect(raw).not.toContain("image_count");
    expect(raw).not.toContain("see_images");
  });

  it("adds image_count and see_images only when the wake has pictures", () => {
    const withImages = buildGrokDispatchBody({
      capabilityToken: CAPABILITY,
      correlationId: CORRELATION,
      bindingId: "pilot-jiang-sicheng",
      grokBotId: "3d97dad9-8a42-4cce-8c47-45d2bb72906d",
      feishuAppId: "cli_vitestnotarealapp",
      chatId: "oc_chat",
      chatKind: "p2p",
      messageId: "om_currentmessage",
      senderOpenId: "ou_sender",
      mentionedBot: false,
      fromWhom: { openId: "ou_sender", isOwner: false },
      text: "[图片]",
      priorTurns: [],
      imageCount: 2,
    });
    expect(withImages.message.image_count).toBe(2);
    expect(withImages.message.see_images).toContain("feishu_get_inbound_image");
    expect(withImages.message.see_images).toContain("从 1 到 2");
    expect(JSON.stringify(withImages)).not.toContain("img_");
  });

  it("keeps a short extract of dropped turns and the recent lines verbatim", () => {
    const turns = Array.from({ length: 20 }, (_, index) => `user:旧话题${index}的原句`);
    const bounded = boundDispatchHistory(turns);
    expect(bounded.prior_turns).toEqual(turns.slice(-PRIOR_TURNS_MAX_COUNT));
    expect(bounded.earlier_summary).toContain("更早对话摘要：");
    expect(bounded.earlier_summary).toContain("旧话题0");
    expect(bounded.earlier_summary).not.toContain("旧话题19");
    expect(bounded.earlier_summary!.length).toBeLessThanOrEqual(PRIOR_SUMMARY_MAX_CHARS);
    const long = Array.from({ length: 5 }, (_, index) => `user:${"长".repeat(2_500)}第${index}段`);
    const byChars = boundDispatchHistory(long);
    expect(byChars.prior_turns?.length).toBeLessThan(long.length);
    expect(byChars.prior_turns?.at(-1)).toBe(long.at(-1));
    expect((byChars.prior_turns ?? []).join("").length).toBeLessThanOrEqual(PRIOR_TURNS_MAX_CHARS);
    expect(byChars.earlier_summary).toContain("长长");
    expect(byChars.earlier_summary!.length).toBeLessThanOrEqual(PRIOR_SUMMARY_MAX_CHARS);
    const raw = JSON.stringify(body(turns));
    assertGatesPrecedeHistory(raw);
    assertSkipHint(raw);
    expect(raw).toContain(CAPABILITY);
    expect(raw).toContain(CORRELATION);
  });

  it("keeps skip_if_no_reply before message when there is no prior history", () => {
    const raw = JSON.stringify(body([]));
    assertSkipHint(raw);
    const parsed = JSON.parse(raw) as { message: { text: string; prior_turns?: string[] } };
    expect(parsed.message.text).toBe("这一轮");
    expect(parsed.message.prior_turns).toBeUndefined();
    expect(raw.indexOf('"prior_turns"')).toBe(-1);
  });

  it("does not alter a short history under the budget", () => {
    const turns = ["user:只有这句"];
    expect(turns.length).toBeLessThan(PRIOR_TURNS_MAX_COUNT);
    expect(turns.join("").length).toBeLessThan(PRIOR_TURNS_MAX_CHARS);
    expect(boundDispatchHistory(turns)).toEqual({ prior_turns: turns });
  });

  it("sends the same ordered packet from the orchestrator", async () => {
    let raw = "";
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      raw = String(init?.body ?? "");
      return new Response("ok", { status: 200 });
    });
    const config: RelayConfig = {
      masterDryRun: false,
      grokDispatchLive: true,
      feishuEgressLive: false,
      mcpHttpBearer: "test-mcp-bearer-secret-32chars",
      enablePilotSyntheticIngress: false,
      capabilityTtlMs: 60_000,
      dedupTtlMs: 86_400_000,
      liveUntilMs: 4_102_444_800_000,
      bindings: [
        {
          bindingId: "pilot-jiang-sicheng",
          feishuAppId: "cli_vitestnotarealapp",
          feishuDomain: "https://open.feishu.cn",
          grokWebhookUrl: "https://grok.example/routine",
          grokWebhookBearer: "whsec_vitest_only",
        },
      ],
    };
    const store = new MemoryRelayStore();
    await store.appendTurn("pilot-jiang-sicheng", "oc_chat", "ou_sender", undefined, { role: "user", text: "早" });
    const orch = new RelayOrchestrator({ config, store, fetchImpl, now: () => 5_000 });
    await orch.handleFeishuMessage("cli_vitestnotarealapp", {
      messageId: "om_currentmessage",
      chatId: "oc_chat",
      chatKind: "p2p",
      senderOpenId: "ou_sender",
      text: "现在",
      mentionedBot: false,
    });
    const parsed = JSON.parse(raw) as {
      relay_capability: string;
      correlation_id: string;
      skip_if_no_reply: string;
      message: { text: string; prior_turns: string[] };
    };
    expect(raw.indexOf(`"relay_capability":"${parsed.relay_capability}"`)).toBeLessThan(raw.indexOf('"prior_turns"'));
    expect(raw.indexOf(`"correlation_id":"${parsed.correlation_id}"`)).toBeLessThan(raw.indexOf('"prior_turns"'));
    expect(raw.indexOf('"skip_if_no_reply"')).toBeGreaterThan(raw.indexOf(`"correlation_id":"${parsed.correlation_id}"`));
    expect(raw.indexOf('"skip_if_no_reply"')).toBeLessThan(raw.indexOf('"prior_turns"'));
    expect(parsed.skip_if_no_reply).toBe(SKIP_IF_NO_REPLY);
    expect(parsed.message.text).toBe("现在");
    expect(parsed.message.text).not.toContain(SKIP_IF_NO_REPLY);
    expect(parsed.message.prior_turns).toEqual(["user:早"]);
    const envelope = JSON.parse(raw) as {
      from_owner?: boolean;
      from_whom: { open_id: string; name?: string; is_owner: boolean };
    };
    expect(envelope.from_owner).toBeUndefined();
    expect(envelope.from_whom).toEqual({ open_id: "ou_sender", is_owner: false });
  });
});
