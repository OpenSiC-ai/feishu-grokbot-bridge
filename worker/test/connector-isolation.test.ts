import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { parseBindingsDocument } from "../src/config-bindings";
import type { RelayConfig } from "../src/config";
import { parseImMessageReceiveV1 } from "../src/feishu/message-parse";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { ParsedFeishuMessage } from "../src/types";

const FAR = 4_102_444_800_000;

function binding(id: string, app: string, bot: string) {
  return {
    bindingId: id,
    grokBotId: bot,
    grokWebhookUrl: `https://grok.example/${id}`,
    grokWebhookBearer: `bearer-${id}`,
    feishuAppId: app,
    feishuAppSecret: `secret-${id}-value`,
    feishuDomain: "https://open.feishu.cn",
    botOpenId: `ou_${id.replace(/-/g, "").slice(0, 12)}`,
    encryptKey: `encrypt-key-${id}-xxxx`,
    verificationToken: `verify-token-${id}-xx`,
  };
}

const botA = binding("bot-a", "cli_appaaaa", "3d97dad9-8a42-4cce-8c47-45d2bb72906d");
const botB = binding("bot-b", "cli_appbbbb", "00000000-0000-4000-8000-0000000000aa");

function config(): RelayConfig {
  return {
    masterDryRun: false,
    grokDispatchLive: true,
    feishuEgressLive: true,
    mcpHttpBearer: "test-mcp-bearer-secret-32chars",
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 60_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: FAR,
    feishuEncryptKey: undefined,
    feishuVerificationToken: undefined,
    feishuBotOpenId: undefined,
    bindings: [botA, botB],
  };
}

function message(partial: Partial<ParsedFeishuMessage>): ParsedFeishuMessage {
  return {
    messageId: "om_isolation0001",
    chatId: "oc_group_a",
    chatKind: "group",
    senderOpenId: "ou_sameperson",
    text: "hello",
    mentionedBot: true,
    ...partial,
  };
}

describe("multi-binding isolation", () => {
  it("keeps the same person apart across bots, chats, and threads", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(`${String(input)} ${String(init?.body ?? "")}`);
      return new Response("ok", { status: 200 });
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 1_000 });
    const first = await orch.handleFeishuMessage(botA.feishuAppId, message({ text: "in-a", rootId: "om_thread1" }));
    await orch.handleFeishuMessage(
      botA.feishuAppId,
      message({ messageId: "om_isolation0002", chatId: "oc_group_b", text: "other-chat", rootId: "om_thread1" })
    );
    await orch.handleFeishuMessage(
      botA.feishuAppId,
      message({ messageId: "om_isolation0003", text: "other-thread", rootId: "om_thread2" })
    );
    const otherBot = await orch.handleFeishuMessage(
      botB.feishuAppId,
      message({ messageId: "om_isolation0004", text: "in-b", rootId: "om_thread1" })
    );
    expect(first.action).toBe("dispatched");
    expect(otherBot.action).toBe("dispatched");
    const grokCalls = calls.filter((line) => line.includes("https://grok.example/"));
    const bodies = grokCalls.map((line) => JSON.parse(line.slice(line.indexOf("{"))) as {
      binding_id: string;
      grok_bot_id: string;
      message: { text: string; prior_turns?: string[] };
    });
    expect(bodies.map((body) => body.binding_id)).toEqual(["bot-a", "bot-a", "bot-a", "bot-b"]);
    expect(bodies[0]?.grok_bot_id).toBe(botA.grokBotId);
    expect(bodies[3]?.grok_bot_id).toBe(botB.grokBotId);
    expect(bodies[1]?.message.prior_turns ?? []).not.toContain("user:in-a");
    expect(bodies[2]?.message.prior_turns ?? []).not.toContain("user:in-a");
    expect(bodies[3]?.message.prior_turns ?? []).not.toContain("user:in-a");
    expect(grokCalls[0]).toContain("https://grok.example/bot-a");
    expect(grokCalls[3]).toContain("https://grok.example/bot-b");
    expect(JSON.stringify(bodies)).not.toContain("xai");
  });

  it("does not treat another bot's mention as this bot", () => {
    const event = {
      message: {
        message_id: "om_mention0001",
        chat_id: "oc_group_a",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "hi" }),
        mentions: [{ id: { open_id: botB.botOpenId } }],
      },
      sender: { sender_id: { open_id: "ou_sameperson" } },
    };
    expect(parseImMessageReceiveV1(event, botA.botOpenId!).ok).toBe(false);
    expect(parseImMessageReceiveV1(event, botB.botOpenId!).ok).toBe(true);
  });

  it("replays one message once and keeps a capability inside its own app", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("tenant_access_token")) {
        return Response.json({ code: 0, tenant_access_token: "t-a" });
      }
      return Response.json({ code: 0, data: { message_id: "om_outplaceholder" } });
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });
    const msg = message({ chatKind: "p2p", text: "ping" });
    const first = await orch.handleFeishuMessage(botA.feishuAppId, msg);
    const second = await orch.handleFeishuMessage(botA.feishuAppId, msg);
    expect(first.action).toBe("dispatched");
    expect(second.action).toBe("duplicate");
    const reply = await orch.completeFeishuReply({ capabilityToken: first.relayCapability!, text: "pong" });
    expect(reply.ok).toBe(true);
    const urls = fetchImpl.mock.calls.map((call) => String(call[0]));
    expect(urls.filter((url) => url.includes("/reply"))).toEqual([
      `https://open.feishu.cn/open-apis/im/v1/messages/${msg.messageId}/reply`,
    ]);
    expect(urls.filter((url) => url.endsWith("/messages/om_outplaceholder"))).toHaveLength(1);
    const tokenBody = String(fetchImpl.mock.calls.find((call) => String(call[0]).includes("tenant_access_token"))?.[1]?.body);
    expect(tokenBody).toContain(botA.feishuAppId);
    expect(tokenBody).not.toContain(botB.feishuAppId);

    const crossed = new RelayOrchestrator({
      config: { ...config(), bindings: [{ ...botA, feishuAppId: botB.feishuAppId }] },
      store,
      fetchImpl,
      now: () => 5_000,
    });
    const mismatch = await crossed.completeFeishuReply({ capabilityToken: first.relayCapability!, text: "no" });
    expect(mismatch.error).toBe("tenant_mismatch");
  });

  it("expires a capability and collapses concurrent duplicates", async () => {
    let now = 1_000;
    const fetchImpl = vi.fn(async () => new Response("ok", { status: 200 }));
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({
      config: { ...config(), capabilityTtlMs: 1_000 },
      store,
      fetchImpl,
      now: () => now,
    });
    const msg = message({ messageId: "om_concurrent01", chatKind: "p2p" });
    const [left, right] = await Promise.all([
      orch.handleFeishuMessage(botA.feishuAppId, msg),
      orch.handleFeishuMessage(botA.feishuAppId, msg),
    ]);
    expect([left.action, right.action].sort()).toEqual(["dispatched", "duplicate"]);
    expect(fetchImpl.mock.calls.filter((call) => String(call[0]).includes("grok.example"))).toHaveLength(1);
    const token = left.relayCapability ?? right.relayCapability!;
    now = 10_000;
    const expired = await orch.completeFeishuReply({ capabilityToken: token, text: "late" });
    expect(expired.error).toBe("invalid_or_expired_capability");
  });

  it("loads two bindings from names only and rejects a pasted secret", () => {
    const raw = readFileSync(new URL("../../connector/example.connector.json", import.meta.url), "utf8");
    const parsed = parseBindingsDocument(raw, {
      REPLACE_APP_SECRET_ONE: "secret-a-example",
      REPLACE_APP_SECRET_TWO: "secret-b-example",
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.bindings.map((item) => item.bindingId)).toEqual(["replace-binding-one", "replace-binding-two"]);
      expect(parsed.bindings[0]?.feishuAppSecret).toBe("secret-a-example");
      expect(parsed.bindings[1]?.feishuAppSecret).toBe("secret-b-example");
    }
    const pasted = parseBindingsDocument(
      JSON.stringify({
        bindings: [
          {
            binding_id: "example-bad",
            feishu_app_id: "cli_examplebad",
            feishu_domain: "https://open.feishu.cn",
            app_secret: "supersecretvalue",
            secret_env: { app_secret: "PILOT_FEISHU_APP_SECRET" },
          },
        ],
      }),
      {}
    );
    expect(pasted.ok).toBe(false);
  });
});
