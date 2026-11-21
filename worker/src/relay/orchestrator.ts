import type { BindingConfig, RelayConfig } from "../config";
import { sendFeishuTextReply } from "../feishu/reply";
import { dispatchGrokRoutineWebhook } from "../grok/webhook-dispatch";
import { feishuEgressLive, grokDispatchLive } from "../lib/egress";
import {
  dispatchDedupKey,
  inboundDedupKey,
  newCapabilityToken,
  newCorrelationId,
  outboundDedupKey,
} from "../lib/id";
import type { RelayStore } from "../store/relay-store";
import type { GrokWebhookDispatchBody, ParsedFeishuMessage, RelayContext } from "../types";

export type RelayOrchestratorDeps = {
  config: RelayConfig;
  store: RelayStore;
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
  ): Promise<{
    action: "dispatched" | "duplicate" | "skipped" | "failed";
    detail?: string;
    relayCapability?: string;
    correlationId?: string;
  }> {
    const binding = this.bindingForApp(feishuAppId);
    if (!binding) return { action: "skipped", detail: "unknown_feishu_app" };
    if (!parsed.text) return { action: "skipped", detail: "empty_text" };

    const now = this.nowMs();
    const inKey = inboundDedupKey(feishuAppId, parsed.messageId);
    if (!(await this.deps.store.markInboundOnce(inKey, this.deps.config.dedupTtlMs, now))) {
      return { action: "duplicate" };
    }

    const whKey = dispatchDedupKey(feishuAppId, parsed.messageId);
    const prior = await this.deps.store.getDispatch(whKey);
    if (prior?.status === "accepted") return { action: "duplicate" };
    if (prior?.status === "failed") {
      await this.deps.store.releaseInboundDedup(inKey);
      if (!(await this.deps.store.markInboundOnce(inKey, this.deps.config.dedupTtlMs, now))) {
        return { action: "duplicate" };
      }
    }

    const capabilityToken = newCapabilityToken();
    const correlationId = newCorrelationId();
    const ctx: RelayContext = {
      capabilityToken,
      correlationId,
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
      replyCompleted: false,
    };
    await this.deps.store.putContext(ctx);

    const priorTurns = await this.deps.store.getTurns(
      binding.bindingId,
      parsed.chatId,
      parsed.senderOpenId,
      parsed.rootId
    );
    await this.deps.store.appendTurn(binding.bindingId, parsed.chatId, parsed.senderOpenId, parsed.rootId, {
      role: "user",
      text: parsed.text,
    });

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
        prior_turns: priorTurns.length ? priorTurns : undefined,
      },
      relay_capability: capabilityToken,
      correlation_id: correlationId,
    };

    const dispatch = await dispatchGrokRoutineWebhook(binding, body, {
      dispatchLive: grokDispatchLive(this.deps.config),
      fetchImpl: this.deps.fetchImpl,
    });

    await this.deps.store.recordDispatch({
      idempotencyKey: whKey,
      status: dispatch.ok ? "accepted" : "failed",
      httpStatus: dispatch.httpStatus,
      atMs: now,
    });

    if (!dispatch.ok) {
      await this.deps.store.deleteContext(capabilityToken);
      await this.deps.store.popLastTurn(binding.bindingId, parsed.chatId, parsed.senderOpenId, parsed.rootId, "user");
      await this.deps.store.releaseInboundDedup(inKey);
      return { action: "failed", detail: dispatch.error ?? "dispatch_failed" };
    }

    return {
      action: "dispatched",
      detail: grokDispatchLive(this.deps.config)
        ? `http_${dispatch.httpStatus}`
        : "grok_dispatch_suppressed",
      relayCapability: capabilityToken,
      correlationId,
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
    suppressed?: string;
    error?: string;
  }> {
    const now = this.nowMs();
    const ctx = await this.deps.store.getContext(args.capabilityToken, now);
    if (!ctx) return { ok: false, error: "invalid_or_expired_capability" };

    const binding = this.deps.config.bindings.find((b) => b.bindingId === ctx.bindingId);
    if (!binding) return { ok: false, error: "binding_not_found" };
    if (binding.feishuAppId !== ctx.feishuAppId) return { ok: false, error: "tenant_mismatch" };

    if (ctx.replyCompleted) {
      return { ok: true, duplicate: true, dryRun: !feishuEgressLive(this.deps.config) };
    }

    const outKey = outboundDedupKey(args.capabilityToken);
    const claim = await this.deps.store.tryClaimOutbound({
      idempotencyKey: outKey,
      capabilityToken: args.capabilityToken,
      status: "pending",
      atMs: now,
    });
    if (claim === "capability_consumed") {
      return { ok: true, duplicate: true, dryRun: !feishuEgressLive(this.deps.config) };
    }
    if (claim === "duplicate") {
      const prior = await this.deps.store.getOutbound(outKey);
      return { ok: true, duplicate: true, dryRun: prior?.status === "dry_run" };
    }
    if (claim === "in_flight") return { ok: false, error: "reply_in_flight" };

    const send = await sendFeishuTextReply(binding, ctx, args.text, {
      egressLive: feishuEgressLive(this.deps.config),
    });

    if (!send.ok) {
      await this.deps.store.recordOutbound({
        idempotencyKey: outKey,
        capabilityToken: args.capabilityToken,
        status: "failed",
        atMs: now,
      });
      return { ok: false, error: send.error ?? "send_failed" };
    }

    await this.deps.store.markReplyCompleted(args.capabilityToken, now);
    await this.deps.store.recordOutbound({
      idempotencyKey: outKey,
      capabilityToken: args.capabilityToken,
      status: send.dryRun ? "dry_run" : "sent",
      atMs: now,
    });

    await this.deps.store.appendTurn(binding.bindingId, ctx.chatId, ctx.senderOpenId, ctx.rootId, {
      role: "assistant",
      text: args.text,
    });

    return { ok: true, dryRun: send.dryRun, suppressed: send.suppressed };
  }
}