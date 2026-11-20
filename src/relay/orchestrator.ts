import type { BindingConfig, RelayConfig } from "../config.js";
import { dispatchGrokRoutineWebhook } from "../grok/webhook-dispatch.js";
import {
  dispatchDedupKey,
  inboundDedupKey,
  newCapabilityToken,
  newCorrelationId,
  outboundDedupKey,
} from "../lib/id.js";
import type { ParsedFeishuMessage } from "../feishu/message-parse.js";
import { sendFeishuTextReply } from "../feishu/reply-client.js";
import type { MemoryRelayStore } from "../store/memory-store.js";
import type { GrokWebhookDispatchBody, RelayContext } from "../types.js";

export type RelayOrchestratorDeps = {
  config: RelayConfig;
  store: MemoryRelayStore;
  now?: () => number;
  fetchImpl?: typeof fetch;
};

export class RelayOrchestrator {
  constructor(private readonly deps: RelayOrchestratorDeps) {}

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now();
  }

  bindingForApp(feishuAppId: string): BindingConfig | undefined {
    return this.deps.config.bindings.find((b) => b.feishuAppId === feishuAppId);
  }

  async handleFeishuMessage(
    feishuAppId: string,
    parsed: ParsedFeishuMessage
  ): Promise<{ action: "dispatched" | "duplicate" | "skipped" | "failed"; detail?: string }> {
    const binding = this.bindingForApp(feishuAppId);
    if (!binding) return { action: "skipped", detail: "unknown_feishu_app" };
    if (!parsed.text) return { action: "skipped", detail: "empty_text" };

    const now = this.nowMs();
    const inKey = inboundDedupKey(feishuAppId, parsed.messageId);
    if (!this.deps.store.markInboundOnce(inKey, this.deps.config.dedupTtlMs, now)) {
      return { action: "duplicate" };
    }

    const whKey = dispatchDedupKey(feishuAppId, parsed.messageId);
    const prior = this.deps.store.getDispatch(whKey);
    if (prior?.status === "accepted") return { action: "duplicate" };

    const capabilityToken = newCapabilityToken();
    const correlationId = newCorrelationId();
    const ctx: RelayContext = {
      capabilityToken,
      bindingId: binding.bindingId,
      feishuAppId,
      grokBotId: binding.grokBotId,
      chatId: parsed.chatId,
      chatKind: parsed.chatKind,
      messageId: parsed.messageId,
      rootId: parsed.rootId,
      parentId: parsed.parentId,
      senderOpenId: parsed.senderOpenId,
      tenantKey: parsed.tenantKey,
      userText: parsed.text,
      createdAtMs: now,
      expiresAtMs: now + this.deps.config.capabilityTtlMs,
      mentionedBot: parsed.mentionedBot,
    };
    this.deps.store.putContext(ctx);
    this.deps.store.appendTurn(binding.bindingId, parsed.chatId, {
      role: "user",
      text: parsed.text,
    });

    const priorTurns = this.deps.store.getTurns(binding.bindingId, parsed.chatId);
    const body: GrokWebhookDispatchBody = {
      relay_version: "0.1",
      event: "feishu.message",
      binding_id: binding.bindingId,
      grok_bot_id: binding.grokBotId,
      feishu: {
        app_id: feishuAppId,
        chat_id: parsed.chatId,
        chat_kind: parsed.chatKind,
        message_id: parsed.messageId,
        sender_open_id: parsed.senderOpenId,
        tenant_key: parsed.tenantKey,
        mentioned_bot: parsed.mentionedBot,
      },
      message: {
        text: parsed.text,
      },
      relay_capability: capabilityToken,
      correlation_id: correlationId,
    };

    const dispatch = await dispatchGrokRoutineWebhook(binding, body, {
      dryRun: this.deps.config.relayDryRun,
      fetchImpl: this.deps.fetchImpl,
    });

    this.deps.store.recordDispatch({
      idempotencyKey: whKey,
      status: dispatch.ok ? "accepted" : "failed",
      httpStatus: dispatch.httpStatus,
      atMs: now,
    });

    if (!dispatch.ok) {
      this.deps.store.deleteContext(capabilityToken);
      return { action: "failed", detail: dispatch.error ?? "dispatch_failed" };
    }

    return {
      action: "dispatched",
      detail: this.deps.config.relayDryRun ? "dry_run" : `http_${dispatch.httpStatus}`,
    };
  }

  async completeFeishuReply(args: {
    capabilityToken: string;
    text: string;
    idempotencyKey?: string;
  }): Promise<{
    ok: boolean;
    duplicate?: boolean;
    dryRun?: boolean;
    error?: string;
  }> {
    const now = this.nowMs();
    const ctx = this.deps.store.getContext(args.capabilityToken, now);
    if (!ctx) {
      return { ok: false, error: "invalid_or_expired_capability" };
    }

    const binding = this.deps.config.bindings.find((b) => b.bindingId === ctx.bindingId);
    if (!binding) {
      return { ok: false, error: "binding_not_found" };
    }

    if (binding.feishuAppId !== ctx.feishuAppId) {
      return { ok: false, error: "tenant_mismatch" };
    }

    const outKey = outboundDedupKey(args.capabilityToken, args.idempotencyKey);
    const prior = this.deps.store.getOutbound(outKey);
    if (prior) {
      return { ok: true, duplicate: true, dryRun: prior.status === "dry_run" };
    }

    const send = await sendFeishuTextReply(binding, ctx, args.text, {
      dryRun: this.deps.config.relayDryRun,
    });

    this.deps.store.recordOutbound({
      idempotencyKey: outKey,
      capabilityToken: args.capabilityToken,
      status: send.dryRun ? "dry_run" : send.ok ? "sent" : "failed",
      atMs: now,
    });

    if (!send.ok) {
      return { ok: false, error: send.error ?? "send_failed" };
    }

    this.deps.store.appendTurn(binding.bindingId, ctx.chatId, {
      role: "assistant",
      text: args.text,
    });

    return { ok: true, dryRun: send.dryRun };
  }
}