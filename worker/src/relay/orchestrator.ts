import type { BindingConfig, RelayConfig } from "../config";
import { editFeishuTextMessage, PLACEHOLDER_TEXT, sendFeishuTextReply } from "../feishu/reply";
import { dispatchGrokRoutineWebhook } from "../grok/webhook-dispatch";
import { feishuEgressLive, grokDispatchLive, wantsGrokDispatch } from "../lib/egress";
import { liveWindowOpen } from "../lib/live-window";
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
  /** Keep work alive after the Feishu callback returns. Ingress must not await the ack send. */
  defer?: (task: Promise<unknown>) => void;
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
    if (wantsGrokDispatch(this.deps.config) && !liveWindowOpen(this.deps.config.liveUntilMs, now)) {
      return { action: "skipped", detail: "live_window_closed" };
    }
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
    const placeholder = this.issuePlaceholder(binding, ctx);
    if (this.deps.defer) this.deps.defer(placeholder);
    else await placeholder;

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
      dispatchLive: grokDispatchLive(this.deps.config, this.nowMs()),
      liveUntilMs: this.deps.config.liveUntilMs,
      nowMs: () => this.nowMs(),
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
      detail: grokDispatchLive(this.deps.config, now)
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

    const trimmed = args.text.trim();
    if (!trimmed) return { ok: false, error: "empty_text" };
    if (trimmed.length > 20_000) return { ok: false, error: "text_too_long" };

    if (
      !this.deps.config.masterDryRun &&
      this.deps.config.feishuEgressLive &&
      !liveWindowOpen(this.deps.config.liveUntilMs, this.nowMs())
    ) {
      return { ok: false, error: "live_window_closed" };
    }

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
    if (claim === "unknown_outcome") {
      return { ok: false, duplicate: true, error: "feishu_reply_unknown" };
    }
    if (claim === "duplicate") {
      const prior = await this.deps.store.getOutbound(outKey);
      if (prior?.status === "unknown") {
        return { ok: false, duplicate: true, error: "feishu_reply_unknown" };
      }
      return { ok: true, duplicate: true, dryRun: prior?.status === "dry_run" };
    }
    if (claim === "in_flight") return { ok: false, error: "reply_in_flight" };

    let placeholderId: string | undefined;
    try {
      placeholderId = await this.placeholderMessageId(ctx);
    } catch (error) {
      if (!(error instanceof PlaceholderBlocked)) throw error;
      await this.deps.store.recordOutbound({
        idempotencyKey: outKey,
        capabilityToken: args.capabilityToken,
        status: "edit_kept",
        atMs: now,
      });
      return { ok: false, error: "feishu_placeholder_pending" };
    }
    const send = placeholderId
      ? await editFeishuTextMessage(binding, placeholderId, trimmed, {
          egressLive: feishuEgressLive(this.deps.config, this.nowMs()),
          liveUntilMs: this.deps.config.liveUntilMs,
          nowMs: () => this.nowMs(),
          fetchImpl: this.deps.fetchImpl,
        })
      : await sendFeishuTextReply(binding, ctx, trimmed, {
          egressLive: feishuEgressLive(this.deps.config, this.nowMs()),
          liveUntilMs: this.deps.config.liveUntilMs,
          nowMs: () => this.nowMs(),
          fetchImpl: this.deps.fetchImpl,
        });

    if (!send.ok) {
      if (placeholderId) {
        await this.deps.store.recordOutbound({
          idempotencyKey: outKey,
          capabilityToken: args.capabilityToken,
          status: send.outcome === "unknown" ? "unknown" : "edit_kept",
          atMs: now,
        });
        return { ok: false, error: publicReplyError(send.error) };
      }
      await this.deps.store.recordOutbound({
        idempotencyKey: outKey,
        capabilityToken: args.capabilityToken,
        status: send.outcome === "unknown" ? "unknown" : "failed",
        atMs: now,
      });
      return { ok: false, error: publicReplyError(send.error) };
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
      text: trimmed,
    });

    return { ok: true, dryRun: send.dryRun, suppressed: send.suppressed };
  }

  private async issuePlaceholder(binding: BindingConfig, ctx: RelayContext): Promise<void> {
    try {
      if (!feishuEgressLive(this.deps.config, this.nowMs())) {
        await this.deps.store.setPlaceholder(ctx.capabilityToken, "none");
        return;
      }
      await this.deps.store.setPlaceholder(ctx.capabilityToken, "pending");
      const sent = await sendFeishuTextReply(binding, ctx, PLACEHOLDER_TEXT, {
        egressLive: true,
        liveUntilMs: this.deps.config.liveUntilMs,
        nowMs: () => this.nowMs(),
        fetchImpl: this.deps.fetchImpl,
      });
      if (sent.ok && sent.feishuMessageId) {
        await this.deps.store.setPlaceholder(ctx.capabilityToken, "sent", sent.feishuMessageId);
        return;
      }
      await this.deps.store.setPlaceholder(
        ctx.capabilityToken,
        sent.outcome === "unknown" ? "uncertain" : "failed"
      );
    } catch {
      // A missing column or store error must not fail the Feishu callback.
    }
  }

  private async placeholderMessageId(ctx: RelayContext): Promise<string | undefined> {
    if (!feishuEgressLive(this.deps.config, this.nowMs())) return undefined;
    const deadline = Date.now() + PLACEHOLDER_WAIT_MS;
    let current = await this.deps.store.getContext(ctx.capabilityToken, this.nowMs());
    while (current && Date.now() < deadline) {
      if (current.placeholderState === "sent" && current.placeholderMessageId) return current.placeholderMessageId;
      if (current.placeholderState === "failed") return undefined;
      if (current.placeholderState === "uncertain") {
        throw new PlaceholderBlocked();
      }
      if (current.placeholderState !== "pending") return undefined;
      await new Promise((resolve) => setTimeout(resolve, 50));
      current = await this.deps.store.getContext(ctx.capabilityToken, this.nowMs());
    }
    throw new PlaceholderBlocked();
  }
}

class PlaceholderBlocked extends Error {}

const PUBLIC_REPLY_ERRORS = new Set([
  "feishu_egress_not_configured",
  "feishu_reply_target_invalid",
  "feishu_token_failed",
  "feishu_api_error",
  "feishu_rate_limited",
  "feishu_reply_unknown",
  "live_window_closed",
  "empty_text",
  "text_too_long",
  "feishu_edit_expired",
  "feishu_edit_rejected",
  "feishu_edit_unknown",
  "feishu_placeholder_pending",
]);

const PLACEHOLDER_WAIT_MS = 8_000;

function publicReplyError(error: string | undefined): string {
  if (error && PUBLIC_REPLY_ERRORS.has(error)) return error;
  return "feishu_api_error";
}