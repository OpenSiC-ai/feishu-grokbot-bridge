import type { BindingConfig, RelayConfig } from "../config";
import { addThinkingReaction, deleteMessageReaction, type ReactionIdDiagnostic } from "../feishu/reaction";
import type { ReplyFormat, ReplyImageInput } from "../feishu/outbound-content";
import { planOutboundReply } from "../feishu/outbound-content";
import { lookupContactDisplayNameByOpenId, lookupContactUserByName, usableSpeakerName } from "../feishu/contact-lookup";
import {
  listJoinedChatDisplayNames,
  lookupChatDisplayNameById,
  lookupJoinedChatByName,
  usableChatDisplayName,
} from "../feishu/joined-chat-lookup";
import { loadDirectReplyContext, loadGroupMentionContext } from "../feishu/group-history";
import { mergeContactAndJoinedChatLookups } from "./merge-direct-lookups";
import { sendFeishuComposedDirect } from "../feishu/direct-send";
import { sendFeishuComposedReply, sendFeishuTextReply } from "../feishu/reply";
import { buildGrokDispatchBody } from "../grok/dispatch-body";
import { dispatchGrokRoutineWebhook } from "../grok/webhook-dispatch";
import {
  containsOpenOwnerCode,
  decideOwnerCode,
  isOwnerCodeText,
  OWNER_BIND_ALREADY_INSTRUCTION,
  OWNER_BIND_SHOW_INSTRUCTION,
  OWNER_BOUND_TEXT,
  OWNER_CODE_CLOSED_TEXT,
  OWNER_CODE_EXPIRED_TEXT,
  OWNER_CODE_LOCKED_TEXT,
  OWNER_CODE_MAX_ATTEMPTS,
  OWNER_CODE_NEW_INSTRUCTION,
  OWNER_CODE_STILL_VALID_INSTRUCTION,
  OWNER_CODE_TTL_MS,
  OWNER_CODE_WRONG_TEXT,
  randomOwnerCode,
  scrubOutboundText,
} from "./owner-code";
import { feishuEgressLive, grokDispatchLive, wantsFeishuEgress } from "../lib/egress";
import { safeJsonForLog } from "../lib/redact";
import {
  dispatchDedupKey,
  inboundDedupKey,
  newCapabilityToken,
  newCorrelationId,
  directOutboundDedupKey,
  outboundDedupKey,
  ownerNotifyKey,
} from "../lib/id";
import { STATUS_NOTICE_BATCH, TIMEOUT_NOTICE_TEXT, WAKE_NOTICE_TEXT } from "./status-notice";
import { OwnerStoreError, type RelayStore, type StatusNoticeKind } from "../store/relay-store";
import {
  CHAT_ID_RE,
  DIRECT_SEND_HOURLY_LIMIT,
  DIRECT_SEND_QPS_WINDOW_MS,
  DIRECT_SEND_USER_QPS,
  OPEN_ID_RE,
  resolveDirectTarget,
  targetIdentity,
  targetMatchesOpenInbound,
  type KnownDirectTarget,
  type ResolvedDirectTarget,
} from "./direct-target";
import type { OwnerBindDispatch, ParsedFeishuMessage, RelayContext } from "../types";

export type RelayOrchestratorDeps = {
  config: RelayConfig;
  store: RelayStore;
  now?: () => number;
  fetchImpl?: typeof fetch;
  /** Keep work alive after the Feishu callback returns. Ingress must not await the reaction. */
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
    action: "dispatched" | "duplicate" | "skipped" | "failed" | "consumed";
    detail?: string;
    relayCapability?: string;
    correlationId?: string;
  }> {
    const binding = this.bindingForApp(feishuAppId);
    if (!binding) return { action: "skipped", detail: "unknown_feishu_app" };
    if (!parsed.text) return { action: "skipped", detail: "empty_text" };

    if (parsed.chatKind === "p2p" && isOwnerCodeText(parsed.text)) {
      const consumed = await this.consumeOwnerCodeMessage(binding, parsed);
      if (consumed) return consumed;
    }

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
    const chatNamePromise = this.resolveGroupChatName(binding, parsed);
    const egressLive = feishuEgressLive(this.deps.config, this.nowMs());
    await this.rememberReaction(capabilityToken, egressLive ? "pending" : "none");
    if (egressLive) {
      const reaction = this.postInboundReaction(binding, ctx);
      if (this.deps.defer) this.deps.defer(reaction);
      else await reaction;
    }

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

    const senderNamePromise = this.senderDisplayName(binding, parsed);
    let groupRecent: Parameters<typeof buildGrokDispatchBody>[0]["groupRecent"];
    let repliedTo: Parameters<typeof buildGrokDispatchBody>[0]["repliedTo"];
    let groupHistoryError: Parameters<typeof buildGrokDispatchBody>[0]["groupHistoryError"];
    if (parsed.chatKind === "group" && parsed.mentionedBot) {
      try {
        const groupContext = await loadGroupMentionContext(binding, parsed, {
          fetchImpl: this.deps.fetchImpl,
          botOpenId: binding.botOpenId,
        });
        groupRecent = groupContext.group_recent;
        repliedTo = groupContext.replied_to;
        groupHistoryError = groupContext.group_history_error;
        if (groupHistoryError) {
          this.logGroupHistory(groupHistoryError);
        }
      } catch {
        groupHistoryError = "feishu_group_history_unavailable";
        this.logGroupHistory(groupHistoryError);
      }
    } else if (parsed.chatKind === "p2p" && parsed.parentId) {
      try {
        const direct = await loadDirectReplyContext(binding, parsed, {
          fetchImpl: this.deps.fetchImpl,
          botOpenId: binding.botOpenId,
        });
        repliedTo = direct.replied_to;
        if (direct.error) this.logReplyParent(direct.error);
      } catch {
        this.logReplyParent("feishu_group_history_unavailable");
      }
    }

    const ownerOpenId = await this.deps.store.getBindingOwner(binding.bindingId);
    let ownerBind: OwnerBindDispatch | undefined;
    let ownerNotifyClaim: string | undefined;
    if (!ownerOpenId) {
      const prepared = await this.prepareUnboundOwnerPrompt(binding.bindingId);
      ownerBind = prepared?.prompt;
      ownerNotifyClaim = prepared?.claimedKey;
    }
    const senderName = await senderNamePromise;
    const chatName = await chatNamePromise;
    const safeChatName = usableChatDisplayName(chatName.cacheName, parsed.chatId);
    const named = { ...parsed, chatName: safeChatName };
    await this.rememberDirectTarget(binding.bindingId, named, now);
    const envelopeChatName =
      parsed.chatKind === "group" ? usableChatDisplayName(chatName.envelopeName, parsed.chatId) : undefined;
    const body = buildGrokDispatchBody({
      capabilityToken,
      correlationId,
      bindingId: binding.bindingId,
      grokBotId: binding.grokBotId,
      fromWhom: {
        openId: parsed.senderOpenId,
        ...(senderName ? { name: senderName } : {}),
        isOwner: Boolean(ownerOpenId) && ownerOpenId === parsed.senderOpenId,
      },
      ownerBind,
      feishuAppId,
      chatId: parsed.chatId,
      chatKind: parsed.chatKind,
      chatName: envelopeChatName,
      messageId: parsed.messageId,
      senderOpenId: parsed.senderOpenId,
      tenantKey: parsed.tenantKey,
      mentionedBot: parsed.mentionedBot,
      text: parsed.text,
      priorTurns,
      groupRecent,
      repliedTo,
      groupHistoryError,
    });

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
      if (ownerNotifyClaim) await this.deps.store.releaseInboundDedup(ownerNotifyClaim);
      await this.quoteWakeNotice(binding, capabilityToken);
      await this.deps.store.deleteContext(capabilityToken);
      await this.deps.store.popLastTurn(binding.bindingId, parsed.chatId, parsed.senderOpenId, parsed.rootId, "user");
      await this.deps.store.releaseInboundDedup(inKey);
      return { action: "failed", detail: dispatch.error ?? "dispatch_failed" };
    }

    if (ownerNotifyClaim && !grokDispatchLive(this.deps.config, this.nowMs())) {
      await this.deps.store.releaseInboundDedup(ownerNotifyClaim);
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

  /**
   * Group inbound: read the current group name with this binding's app.
   * A live name wins, including after a rename. A miss keeps an event name when one exists.
   * Neither path blocks dispatch. p2p has no group name.
   */
  private async resolveGroupChatName(
    binding: BindingConfig,
    parsed: ParsedFeishuMessage
  ): Promise<{ envelopeName?: string; cacheName?: string }> {
    if (parsed.chatKind !== "group") return {};
    if (this.deps.config.masterDryRun) {
      return { envelopeName: parsed.chatName, cacheName: parsed.chatName };
    }
    try {
      const looked = await lookupChatDisplayNameById(binding, parsed.chatId, {
        fetchImpl: this.deps.fetchImpl,
      });
      if (looked.name) return { envelopeName: looked.name, cacheName: looked.name };
    } catch {
      return { envelopeName: parsed.chatName, cacheName: parsed.chatName };
    }
    return { envelopeName: parsed.chatName, cacheName: parsed.chatName };
  }

  /**
   * Read-only list of current group display names for this binding's Feishu app.
   * Does not write known targets and does not return chat_id or other raw ids.
   */
  async listJoinedChats(bindingId: string): Promise<
    | { ok: true; chat_names: string[] }
    | {
        ok: false;
        error:
          | "binding_not_found"
          | "feishu_chat_list_permission"
          | "feishu_chat_list_too_large"
          | "feishu_token_failed"
          | "feishu_egress_not_configured"
          | "feishu_api_error";
      }
  > {
    const binding = this.deps.config.bindings.find((item) => item.bindingId === bindingId);
    if (!binding) return { ok: false, error: "binding_not_found" };
    const listed = await listJoinedChatDisplayNames(binding, { fetchImpl: this.deps.fetchImpl });
    if (!listed.ok) return { ok: false, error: listed.error };
    return { ok: true, chat_names: listed.names };
  }

  /**
   * Prefer a usable name already on the inbound event.
   * Otherwise one contact read by open_id. A miss does not stop dispatch.
   */
  private async senderDisplayName(binding: BindingConfig, parsed: ParsedFeishuMessage): Promise<string | undefined> {
    const fromEvent = usableSpeakerName(parsed.senderName, parsed.senderOpenId);
    if (fromEvent) return fromEvent;
    if (this.deps.config.masterDryRun) return undefined;
    try {
      const looked = await lookupContactDisplayNameByOpenId(binding, parsed.senderOpenId, {
        fetchImpl: this.deps.fetchImpl,
      });
      return looked.name;
    } catch {
      return undefined;
    }
  }

  /**
   * Feishu woke an unbound binding. Reuse the open code, or mint one.
   * The digits go in the envelope once per open code. A failed or suppressed
   * dispatch releases that claim so the next inbound can show them.
   * Does not replace an owner. A missing owner table does not stop the chat.
   */
  private async prepareUnboundOwnerPrompt(bindingId: string): Promise<
    { prompt: OwnerBindDispatch; claimedKey?: string } | undefined
  > {
    const now = this.nowMs();
    try {
      const existing = await this.deps.store.getOwnerChallenge(bindingId);
      if (existing && existing.state === "open" && existing.expiresAtMs > now) {
        return this.claimOwnerPrompt(bindingId, existing.code, existing.expiresAtMs, existing.createdAtMs, now);
      }
      const code = randomOwnerCode();
      await this.deps.store.putOwnerChallenge({
        bindingId,
        code,
        expiresAtMs: now + OWNER_CODE_TTL_MS,
        attempts: 0,
        createdAtMs: now,
        state: "open",
      });
      const stored = await this.deps.store.getOwnerChallenge(bindingId);
      if (!stored || stored.state !== "open" || stored.expiresAtMs <= now) return undefined;
      return this.claimOwnerPrompt(bindingId, stored.code, stored.expiresAtMs, stored.createdAtMs, now);
    } catch (error) {
      if (error instanceof OwnerStoreError) {
        console.log(
          safeJsonForLog({
            msg: "owner_code",
            binding_id: bindingId,
            action: "prompt_skipped",
            detail: "owner_store_unavailable",
          })
        );
        return undefined;
      }
      throw error;
    }
  }

  private async claimOwnerPrompt(
    bindingId: string,
    code: string,
    expiresAtMs: number,
    createdAtMs: number,
    now: number
  ): Promise<{ prompt: OwnerBindDispatch; claimedKey?: string }> {
    const key = ownerNotifyKey(bindingId, createdAtMs);
    const claimed = await this.deps.store.markInboundOnce(key, Math.max(1, expiresAtMs - now), now);
    const expiresInSec = Math.max(1, Math.ceil((expiresAtMs - now) / 1000));
    if (!claimed) {
      return {
        prompt: {
          show_code: false,
          already_notified: true,
          expires_in_sec: expiresInSec,
          instruction: OWNER_BIND_ALREADY_INSTRUCTION,
        },
      };
    }
    return {
      claimedKey: key,
      prompt: {
        show_code: true,
        already_notified: false,
        expires_in_sec: expiresInSec,
        code,
        instruction: OWNER_BIND_SHOW_INSTRUCTION,
      },
    };
  }

  private guardOutbound(
    text: string,
    images: ReplyImageInput[] | undefined,
    code: string | undefined
  ): { ok: true; text: string; images?: ReplyImageInput[]; removed: boolean } | { ok: false; error: "owner_code_blocked" } {
    const scrubbed = scrubOutboundText(text, code);
    if (scrubbed.leaked) return { ok: false, error: "owner_code_blocked" };
    let removed = scrubbed.removed;
    const kept: ReplyImageInput[] = [];
    for (const image of images ?? []) {
      const alt = image.alt ? scrubOutboundText(image.alt, code) : undefined;
      if (alt?.leaked) return { ok: false, error: "owner_code_blocked" };
      if (alt?.removed) removed = true;
      const url = image.url ?? "";
      const key = image.image_key ?? "";
      if ((url && code && containsOpenOwnerCode(url, code)) || (key && code && containsOpenOwnerCode(key, code))) {
        removed = true;
        continue;
      }
      kept.push(alt?.removed ? { ...image, alt: alt.text } : image);
    }
    if (!scrubbed.text && kept.length === 0 && (removed || (code ? containsOpenOwnerCode(text, code) : false))) {
      return { ok: false, error: "owner_code_blocked" };
    }
    return { ok: true, text: scrubbed.text, images: images ? kept : undefined, removed };
  }

  private rememberedOutboundText(text: string, code: string | undefined): string {
    const scrubbed = scrubOutboundText(text, code);
    if (scrubbed.leaked) return "";
    return scrubbed.text;
  }

  private async currentOpenOwnerCode(bindingId: string): Promise<string | undefined> {
    try {
      const challenge = await this.deps.store.getOwnerChallenge(bindingId);
      if (!challenge || challenge.state !== "open" || challenge.expiresAtMs <= this.nowMs()) return undefined;
      return challenge.code;
    } catch (error) {
      if (error instanceof OwnerStoreError) return undefined;
      throw error;
    }
  }

  /**
   * Issue or repeat this binding's owner code when the tool is called.
   * A missing owner does not push a code into a native Grok turn.
   * replaceOwner is only the explicit change path.
   * A still-open code is returned as-is so one call cannot rotate it.
   */
  async issueOwnerCode(args: { bindingId: string; replaceOwner: boolean }): Promise<
    | {
        ok: true;
        owner_bound: true;
        code_issued: false;
      }
    | {
        ok: true;
        code: string;
        still_valid: boolean;
        expires_in_sec: number;
        owner_bound: boolean;
        instruction: string;
      }
    | { ok: false; error: "binding_not_found" | "owner_store_unavailable" }
  > {
    const binding = this.deps.config.bindings.find((item) => item.bindingId === args.bindingId);
    if (!binding) return { ok: false, error: "binding_not_found" };
    try {
      const owner = await this.deps.store.getBindingOwner(args.bindingId);
      if (owner && !args.replaceOwner) return { ok: true, owner_bound: true, code_issued: false };
      const now = this.nowMs();
      const existing = await this.deps.store.getOwnerChallenge(args.bindingId);
      if (existing && existing.state === "open" && existing.expiresAtMs > now) {
        return {
          ok: true,
          code: existing.code,
          still_valid: true,
          expires_in_sec: Math.max(1, Math.ceil((existing.expiresAtMs - now) / 1000)),
          owner_bound: Boolean(owner),
          instruction: OWNER_CODE_STILL_VALID_INSTRUCTION,
        };
      }
      const code = randomOwnerCode();
      await this.deps.store.putOwnerChallenge({
        bindingId: args.bindingId,
        code,
        expiresAtMs: now + OWNER_CODE_TTL_MS,
        attempts: 0,
        createdAtMs: now,
        state: "open",
      });
      return {
        ok: true,
        code,
        still_valid: false,
        expires_in_sec: OWNER_CODE_TTL_MS / 1000,
        owner_bound: Boolean(owner),
        instruction: OWNER_CODE_NEW_INSTRUCTION,
      };
    } catch (error) {
      if (error instanceof OwnerStoreError) return { ok: false, error: "owner_store_unavailable" };
      throw error;
    }
  }

  /**
   * p2p six-digit traffic that matches an in-flight code. Group messages are not passed here.
   * Returns undefined when the text should continue as a normal inbound.
   * A handled message is not dispatched and does not wake the bot.
   */
  private async consumeOwnerCodeMessage(
    binding: BindingConfig,
    parsed: ParsedFeishuMessage
  ): Promise<{ action: "consumed" | "duplicate"; detail?: string } | undefined> {
    let challenge;
    try {
      challenge = await this.deps.store.getOwnerChallenge(binding.bindingId);
    } catch (error) {
      if (error instanceof OwnerStoreError) return undefined;
      throw error;
    }
    const decision = decideOwnerCode(challenge, parsed.text, this.nowMs());
    if (!decision.handled) return undefined;

    const now = this.nowMs();
    const inKey = inboundDedupKey(binding.feishuAppId, parsed.messageId);
    if (!(await this.deps.store.markInboundOnce(inKey, this.deps.config.dedupTtlMs, now))) {
      return { action: "duplicate" };
    }

    try {
      if (decision.kind === "match") {
        if (!OPEN_ID_RE.test(parsed.senderOpenId)) {
          await this.deps.store.consumeOwnerChallenge(binding.bindingId, decision.code, now);
          await this.replyOwnerNotice(binding, parsed, OWNER_CODE_CLOSED_TEXT);
          return { action: "consumed", detail: "owner_code_rejected" };
        }
        const consumed = await this.deps.store.consumeOwnerChallenge(binding.bindingId, decision.code, now);
        if (!consumed) {
          await this.replyOwnerNotice(binding, parsed, OWNER_CODE_CLOSED_TEXT);
          return { action: "consumed", detail: "owner_code_rejected" };
        }
        await this.deps.store.setBindingOwner(binding.bindingId, parsed.senderOpenId, now);
        await this.replyOwnerNotice(binding, parsed, OWNER_BOUND_TEXT);
        return { action: "consumed", detail: "owner_bound" };
      }
      if (decision.kind === "wrong") {
        const failure = await this.deps.store.recordOwnerCodeFailure(
          binding.bindingId,
          now,
          OWNER_CODE_MAX_ATTEMPTS
        );
        await this.replyOwnerNotice(
          binding,
          parsed,
          failure === "locked" ? OWNER_CODE_LOCKED_TEXT : OWNER_CODE_WRONG_TEXT
        );
        return { action: "consumed", detail: failure === "locked" ? "owner_code_locked" : "owner_code_rejected" };
      }
      if (decision.kind === "expired") {
        await this.replyOwnerNotice(binding, parsed, OWNER_CODE_EXPIRED_TEXT);
        return { action: "consumed", detail: "owner_code_expired" };
      }
      await this.replyOwnerNotice(binding, parsed, OWNER_CODE_LOCKED_TEXT);
      return { action: "consumed", detail: "owner_code_locked" };
    } catch (error) {
      if (error instanceof OwnerStoreError) {
        await this.replyOwnerNotice(binding, parsed, OWNER_CODE_CLOSED_TEXT);
        return { action: "consumed", detail: "owner_store_unavailable" };
      }
      throw error;
    }
  }

  /** Confirm in the same p2p thread. The text never includes the code. */
  private async replyOwnerNotice(binding: BindingConfig, parsed: ParsedFeishuMessage, text: string): Promise<void> {
    const now = this.nowMs();
    const ctx: RelayContext = {
      capabilityToken: "owner-notice",
      bindingId: binding.bindingId,
      feishuAppId: binding.feishuAppId,
      grokBotId: binding.grokBotId,
      chatId: parsed.chatId,
      chatKind: "p2p",
      messageId: parsed.messageId,
      senderOpenId: parsed.senderOpenId,
      userText: "",
      createdAtMs: now,
      expiresAtMs: now,
      mentionedBot: false,
      replyCompleted: false,
    };
    try {
      await sendFeishuTextReply(binding, ctx, text, {
        egressLive: feishuEgressLive(this.deps.config, now),
        fetchImpl: this.deps.fetchImpl,
        nowMs: () => this.nowMs(),
        uuidMaterial: `owner:${binding.bindingId}:${parsed.messageId}:${text}`,
        openOwnerCode: await this.currentOpenOwnerCode(binding.bindingId),
      });
    } catch (error) {
      console.log(
        safeJsonForLog({
          msg: "owner_code",
          binding_id: binding.bindingId,
          action: "reply_failed",
          detail: error instanceof Error ? error.name : "reply_failed",
        })
      );
    }
  }

  async completeFeishuReply(args: {
    capabilityToken: string;
    text: string;
    format?: ReplyFormat;
    images?: ReplyImageInput[];
    idempotencyKey?: string;
  }): Promise<{
    ok: boolean;
    duplicate?: boolean;
    dryRun?: boolean;
    suppressed?: string;
    error?: string;
    owner_code_removed?: boolean;
  }> {
    const now = this.nowMs();
    const ctx = await this.deps.store.getContext(args.capabilityToken, now);
    if (!ctx) return { ok: false, error: "invalid_or_expired_capability" };

    const binding = this.deps.config.bindings.find((b) => b.bindingId === ctx.bindingId);
    if (!binding) return { ok: false, error: "binding_not_found" };
    if (binding.feishuAppId !== ctx.feishuAppId) return { ok: false, error: "tenant_mismatch" };
    if ((ctx.turnOutcome ?? "open") === "silent") {
      await this.clearThinkingReaction(binding, args.capabilityToken);
      return { ok: false, error: "turn_declined" };
    }
    if (ctx.replyCompleted) {
      await this.clearThinkingReaction(binding, args.capabilityToken);
      return { ok: true, duplicate: true, dryRun: !feishuEgressLive(this.deps.config) };
    }

    const openCode = await this.currentOpenOwnerCode(ctx.bindingId);
    const guarded = this.guardOutbound(args.text, args.images, openCode);
    if (!guarded.ok) return { ok: false, error: guarded.error };
    const trimmed = guarded.text;
    const planned = planOutboundReply(trimmed, guarded.images, args.format);
    if (!planned.ok) return { ok: false, error: publicReplyError(planned.error) };

    const outKey = outboundDedupKey(args.capabilityToken);
    const claim = await this.deps.store.tryClaimOutbound({
      idempotencyKey: outKey,
      capabilityToken: args.capabilityToken,
      status: "pending",
      atMs: now,
    });
    if (claim === "capability_consumed") {
      await this.clearThinkingReaction(binding, args.capabilityToken);
      return { ok: true, duplicate: true, dryRun: !feishuEgressLive(this.deps.config) };
    }
    if (claim === "unknown_outcome") {
      await this.clearThinkingReaction(binding, args.capabilityToken);
      return { ok: false, duplicate: true, error: "feishu_reply_unknown" };
    }
    if (claim === "duplicate") {
      const prior = await this.deps.store.getOutbound(outKey);
      if (prior?.status === "unknown") {
        await this.clearThinkingReaction(binding, args.capabilityToken);
        return { ok: false, duplicate: true, error: "feishu_reply_unknown" };
      }
      await this.clearThinkingReaction(binding, args.capabilityToken);
      return { ok: true, duplicate: true, dryRun: prior?.status === "dry_run" };
    }
    if (claim === "in_flight") return { ok: false, error: "reply_in_flight" };

    await this.waitForReaction(args.capabilityToken);
    const send = await sendFeishuComposedReply(
      binding,
      ctx,
      { text: trimmed, format: args.format, images: guarded.images },
      {
        egressLive: feishuEgressLive(this.deps.config, this.nowMs()),
        liveUntilMs: this.deps.config.liveUntilMs,
        nowMs: () => this.nowMs(),
        fetchImpl: this.deps.fetchImpl,
        openOwnerCode: openCode,
      }
    );

    if (!send.ok) {
      await this.deps.store.recordOutbound({
        idempotencyKey: outKey,
        capabilityToken: args.capabilityToken,
        status: send.outcome === "unknown" ? "unknown" : "failed",
        atMs: now,
      });
      await this.clearThinkingReaction(binding, args.capabilityToken);
      return { ok: false, error: publicReplyError(send.error) };
    }

    await this.deps.store.markReplyCompleted(args.capabilityToken, now);
    await this.deps.store.recordOutbound({
      idempotencyKey: outKey,
      capabilityToken: args.capabilityToken,
      status: send.dryRun ? "dry_run" : "sent",
      atMs: now,
    });

    const remembered = this.rememberedOutboundText(send.storedText || trimmed, openCode);
    await this.deps.store.appendTurn(binding.bindingId, ctx.chatId, ctx.senderOpenId, ctx.rootId, {
      role: "assistant",
      text: remembered,
    });
    await this.clearThinkingReaction(binding, args.capabilityToken);

    return {
      ok: true,
      dryRun: send.dryRun,
      suppressed: send.suppressed,
      ...(guarded.removed ? { owner_code_removed: true } : {}),
    };
  }

  async completeFeishuDirect(args: {
    bindingId: string;
    text: string;
    idempotencyKey: string;
    format?: ReplyFormat;
    images?: ReplyImageInput[];
    target?: string;
  }): Promise<{
    ok: boolean;
    duplicate?: boolean;
    dryRun?: boolean;
    suppressed?: string;
    error?: string;
    owner_code_removed?: boolean;
  }> {
    const now = this.nowMs();
    const binding = this.deps.config.bindings.find((item) => item.bindingId === args.bindingId);
    if (!binding) return { ok: false, error: "binding_not_found" };

    const openInbounds = await this.deps.store.listOpenInboundConversations(binding.bindingId, now);
    if (openInbounds.length > 0 && args.target === undefined) {
      return { ok: false, error: "use_feishu_send_reply" };
    }

    const idempotencyKey = normalizeIdempotencyKey(args.idempotencyKey);
    if (!idempotencyKey) return { ok: false, error: "invalid_idempotency_key" };

    const openCode = await this.currentOpenOwnerCode(binding.bindingId);
    const guarded = this.guardOutbound(args.text, args.images, openCode);
    if (!guarded.ok) return { ok: false, error: guarded.error };
    const trimmed = guarded.text;
    const planned = planOutboundReply(trimmed, guarded.images, args.format);
    if (!planned.ok) return { ok: false, error: publicReplyError(planned.error) };

    const known = await this.deps.store.listKnownDirectTargets(binding.bindingId);
    const resolved = resolveDirectTarget({
      target: args.target,
      known,
      allowlist: binding.directAllowlist ?? [],
    });
    let target: ResolvedDirectTarget;
    if (resolved.ok) {
      target = resolved.target;
    } else if (resolved.error === "target_not_found" && typeof args.target === "string") {
      const lookupDeps = { fetchImpl: this.deps.fetchImpl };
      const [contact, chats] = await Promise.all([
        lookupContactUserByName(binding, args.target, lookupDeps),
        lookupJoinedChatByName(binding, args.target, lookupDeps),
      ]);
      const merged = mergeContactAndJoinedChatLookups(contact, chats);
      if (!merged.ok) return { ok: false, error: publicReplyError(merged.error) };
      target = merged.target;
    } else {
      return { ok: false, error: resolved.error };
    }

    if (openInbounds.length > 0 && targetMatchesOpenInbound(target, openInbounds)) {
      return { ok: false, error: "use_feishu_send_reply" };
    }

    const outKey = directOutboundDedupKey(binding.bindingId, idempotencyKey);
    const claim = await this.deps.store.tryClaimDirectOutbound({
      idempotencyKey: outKey,
      bindingId: binding.bindingId,
      status: "pending",
      atMs: now,
    });
    if (claim === "unknown_outcome") {
      return { ok: false, duplicate: true, error: "feishu_reply_unknown" };
    }
    if (claim === "duplicate") {
      const prior = await this.deps.store.getDirectOutbound(outKey);
      if (prior?.status === "unknown") {
        return { ok: false, duplicate: true, error: "feishu_reply_unknown" };
      }
      return { ok: true, duplicate: true, dryRun: prior?.status === "dry_run" };
    }
    if (claim === "in_flight") return { ok: false, error: "reply_in_flight" };

    const hourlyLimit = this.deps.config.directHourlyLimit ?? DIRECT_SEND_HOURLY_LIMIT;
    if (!(await this.deps.store.reserveDirectHourly(binding.bindingId, now, hourlyLimit))) {
      await this.deps.store.recordDirectOutbound({
        idempotencyKey: outKey,
        bindingId: binding.bindingId,
        status: "failed",
        atMs: now,
      });
      return { ok: false, error: "direct_rate_limited" };
    }

    const receiveKey = targetIdentity(target);
    const recent = await this.deps.store.countDirectBeats(
      binding.bindingId,
      receiveKey,
      now - DIRECT_SEND_QPS_WINDOW_MS,
      now
    );
    if (recent >= DIRECT_SEND_USER_QPS) {
      await this.deps.store.releaseDirectHourly(binding.bindingId, now);
      await this.deps.store.recordDirectOutbound({
        idempotencyKey: outKey,
        bindingId: binding.bindingId,
        status: "failed",
        atMs: now,
      });
      return { ok: false, error: "feishu_rate_limited" };
    }

    const send = await sendFeishuComposedDirect(
      binding,
      target,
      { text: trimmed, format: args.format, images: guarded.images },
      {
        egressLive: feishuEgressLive(this.deps.config, this.nowMs()),
        liveUntilMs: this.deps.config.liveUntilMs,
        nowMs: () => this.nowMs(),
        fetchImpl: this.deps.fetchImpl,
        uuidMaterial: outKey,
        openOwnerCode: openCode,
      }
    );

    if (!send.ok) {
      if (send.outcome !== "unknown") await this.deps.store.releaseDirectHourly(binding.bindingId, now);
      await this.deps.store.recordDirectOutbound({
        idempotencyKey: outKey,
        bindingId: binding.bindingId,
        status: send.outcome === "unknown" ? "unknown" : "failed",
        atMs: now,
      });
      if (send.outcome === "unknown") {
        await this.deps.store.addDirectBeat(binding.bindingId, receiveKey, now);
      }
      return { ok: false, error: publicReplyError(send.error) };
    }

    await this.deps.store.recordDirectOutbound({
      idempotencyKey: outKey,
      bindingId: binding.bindingId,
      status: send.dryRun ? "dry_run" : "sent",
      atMs: now,
    });
    if (!send.dryRun) {
      await this.deps.store.addDirectBeat(binding.bindingId, receiveKey, now);
    } else {
      await this.deps.store.releaseDirectHourly(binding.bindingId, now);
    }

    const chatId = send.chatId || target.chatId;
    const remembered: KnownDirectTarget = {
      bindingId: binding.bindingId,
      kind: target.kind,
      receiveId: target.receiveId,
      receiveIdType: target.receiveIdType,
      chatId,
      updatedAtMs: now,
    };
    if (typeof args.target === "string") {
      const displayName = args.target.normalize("NFC").trim().replace(/\s+/g, " ");
      if (displayName) remembered.displayName = displayName;
    }
    await this.deps.store.upsertKnownDirectTarget(remembered);
    if (target.kind === "p2p" && target.receiveIdType === "open_id" && chatId) {
      await this.deps.store.appendTurn(binding.bindingId, chatId, target.receiveId, undefined, {
        role: "assistant",
        text: this.rememberedOutboundText(send.storedText || trimmed, openCode),
      });
    }

    return {
      ok: true,
      dryRun: send.dryRun,
      suppressed: send.suppressed,
      ...(guarded.removed ? { owner_code_removed: true } : {}),
    };
  }

  async declineFeishuReply(args: { capabilityToken: string }): Promise<{
    ok: boolean;
    duplicate?: boolean;
    dryRun?: boolean;
    error?: string;
  }> {
    const now = this.nowMs();
    const ctx = await this.deps.store.getContext(args.capabilityToken, now);
    if (!ctx) return { ok: false, error: "invalid_or_expired_capability" };
    const binding = this.deps.config.bindings.find((item) => item.bindingId === ctx.bindingId);
    if (!binding) return { ok: false, error: "binding_not_found" };
    if (binding.feishuAppId !== ctx.feishuAppId) return { ok: false, error: "tenant_mismatch" };

    const outbound = await this.deps.store.getOutbound(outboundDedupKey(args.capabilityToken));
    if (ctx.replyCompleted || outbound?.status === "sent" || outbound?.status === "dry_run") {
      await this.clearThinkingReaction(binding, args.capabilityToken);
      return { ok: true, duplicate: true, dryRun: outbound?.status === "dry_run" || !feishuEgressLive(this.deps.config) };
    }
    if ((ctx.turnOutcome ?? "open") === "silent") {
      await this.clearThinkingReaction(binding, args.capabilityToken);
      return { ok: true, duplicate: true, dryRun: !feishuEgressLive(this.deps.config) };
    }
    if (outbound?.status === "pending" && now - outbound.atMs < 60_000) {
      return { ok: false, error: "reply_in_flight" };
    }

    const claimed = await this.deps.store.claimSilence(args.capabilityToken, now);
    if (!claimed) {
      const again = await this.deps.store.getContext(args.capabilityToken, now);
      if (again?.replyCompleted || again?.turnOutcome === "silent") {
        await this.clearThinkingReaction(binding, args.capabilityToken);
        return { ok: true, duplicate: true, dryRun: !feishuEgressLive(this.deps.config) };
      }
      return { ok: false, error: "invalid_or_expired_capability" };
    }
    await this.clearThinkingReaction(binding, args.capabilityToken);
    return { ok: true, dryRun: !feishuEgressLive(this.deps.config) };
  }

  /**
   * Quote the slow-reply sentence onto wakes that are still open.
   * Does not mark the formal reply used, so a later feishu_send_reply still sends.
   */
  async sweepTimeoutNotices(): Promise<{ checked: number; noticed: number }> {
    try {
      if (!feishuEgressLive(this.deps.config, this.nowMs())) return { checked: 0, noticed: 0 };
      const now = this.nowMs();
      const tokens = await this.deps.store.listDueTimeoutTokens(now, STATUS_NOTICE_BATCH);
      let noticed = 0;
      for (const token of tokens) {
        const prior = await this.deps.store.getOutbound(outboundDedupKey(token));
        if (prior && prior.status !== "failed") continue;
        const claimed = await this.deps.store.claimNotice(token, "timeout", now);
        if (!claimed) continue;
        const binding = this.deps.config.bindings.find((item) => item.bindingId === claimed.bindingId);
        if (!binding || binding.feishuAppId !== claimed.feishuAppId) {
          await this.deps.store.settleNotice(token, "none");
          continue;
        }
        await this.deliverStatusNotice(binding, token, "timeout");
        const after = await this.deps.store.getContextAny(token);
        if (after?.statusNotice === "timeout") noticed += 1;
      }
      return { checked: tokens.length, noticed };
    } catch {
      this.logReaction("notice_failed", "store_error");
      return { checked: 0, noticed: 0 };
    }
  }

  private async quoteWakeNotice(binding: BindingConfig, capabilityToken: string): Promise<void> {
    if (!feishuEgressLive(this.deps.config, this.nowMs())) return;
    const claimed = await this.deps.store.claimNotice(capabilityToken, "wake", this.nowMs());
    if (!claimed) {
      await this.clearThinkingReaction(binding, capabilityToken);
      return;
    }
    await this.deliverStatusNotice(binding, capabilityToken, "wake");
  }

  /** Remove the thinking emoji, then quote one fixed sentence. Does not call markReplyCompleted. */
  private async deliverStatusNotice(
    binding: BindingConfig,
    capabilityToken: string,
    kind: StatusNoticeKind
  ): Promise<void> {
    try {
      await this.clearThinkingReaction(binding, capabilityToken);
      const current = await this.deps.store.getContextAny(capabilityToken);
      if (!current || current.replyCompleted || (current.turnOutcome ?? "open") === "silent") {
        await this.deps.store.settleNotice(capabilityToken, "none");
        return;
      }
      const sent = await sendFeishuTextReply(binding, current, kind === "timeout" ? TIMEOUT_NOTICE_TEXT : WAKE_NOTICE_TEXT, {
        egressLive: true,
        fetchImpl: this.deps.fetchImpl,
        liveUntilMs: this.deps.config.liveUntilMs,
        nowMs: () => this.nowMs(),
        uuidMaterial: `${capabilityToken}:notice:${kind}`,
        openOwnerCode: await this.currentOpenOwnerCode(binding.bindingId),
      });
      if (!sent.ok && sent.outcome !== "unknown") {
        await this.deps.store.settleNotice(capabilityToken, "none");
        this.logReaction("notice_failed", kind === "timeout" ? "timeout_notice" : "wake_notice");
        return;
      }
      await this.deps.store.settleNotice(capabilityToken, kind);
    } catch {
      await this.deps.store.settleNotice(capabilityToken, "none").catch(() => undefined);
      this.logReaction("notice_failed", "store_error");
    }
  }

  private logGroupHistory(reason: string): void {
    console.log(safeJsonForLog({ msg: "feishu_group_history", reason }));
  }

  private logReplyParent(reason: string): void {
    console.log(safeJsonForLog({ msg: "feishu_reply_parent", reason }));
  }

    private async rememberDirectTarget(
    bindingId: string,
    parsed: ParsedFeishuMessage,
    nowMs: number
  ): Promise<void> {
    if (parsed.chatKind === "p2p") {
      if (!OPEN_ID_RE.test(parsed.senderOpenId)) return;
      await this.deps.store.upsertKnownDirectTarget({
        bindingId,
        kind: "p2p",
        receiveId: parsed.senderOpenId,
        receiveIdType: "open_id",
        displayName: parsed.senderName,
        chatId: parsed.chatId,
        updatedAtMs: nowMs,
      });
      return;
    }
    if (!CHAT_ID_RE.test(parsed.chatId)) return;
    await this.deps.store.upsertKnownDirectTarget({
      bindingId,
      kind: "group",
      receiveId: parsed.chatId,
      receiveIdType: "chat_id",
      displayName: parsed.chatName,
      chatId: parsed.chatId,
      updatedAtMs: nowMs,
    });
  }

  private async postInboundReaction(binding: BindingConfig, ctx: RelayContext): Promise<void> {
    const current = await this.deps.store.getContext(ctx.capabilityToken, this.nowMs());
    if (!current || current.reactionState !== "pending") return;
    try {
      const added = await addThinkingReaction(binding, ctx.messageId, {
        egressLive: true,
        liveUntilMs: this.deps.config.liveUntilMs,
        nowMs: () => this.nowMs(),
        fetchImpl: this.deps.fetchImpl,
      });
      if (added.ok && added.reactionId) {
        await this.rememberReaction(ctx.capabilityToken, "added", {
          reactionId: added.reactionId,
          messageId: ctx.messageId,
        });
        return;
      }
      const reason = publicReactionReason(added.error);
      const state = added.outcome === "unknown" ? "uncertain" : "failed";
      await this.rememberReaction(ctx.capabilityToken, state, { error: reason });
      this.logReaction("add_failed", reason, added.feishuCode, added.diagnostic);
    } catch {
      await this.rememberReaction(ctx.capabilityToken, "failed", { error: "store_error" });
      this.logReaction("add_failed", "store_error");
    }
  }

  /** Wait until the reaction is stored, failed, or the wait expires. The answer is still sent. */
  private async waitForReaction(capabilityToken: string): Promise<void> {
    if (!feishuEgressLive(this.deps.config, this.nowMs())) return;
    const deadline = Date.now() + REACTION_WAIT_MS;
    for (;;) {
      const current = await this.deps.store.getContext(capabilityToken, this.nowMs());
      if (!current || (current.reactionState ?? "none") !== "pending") return;
      if (Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  private async clearThinkingReaction(binding: BindingConfig, capabilityToken: string): Promise<void> {
    try {
      if (!wantsFeishuEgress(this.deps.config)) return;
      if (feishuEgressLive(this.deps.config, this.nowMs())) await this.waitForReaction(capabilityToken);
      const current = await this.deps.store.getContextAny(capabilityToken);
      if (!current || current.reactionState !== "added" || !current.reactionId) return;
      const removed = await deleteMessageReaction(
        binding,
        current.reactionMessageId ?? current.messageId,
        current.reactionId,
        {
          egressLive: true,
          ignoreClosedWindow: true,
          liveUntilMs: this.deps.config.liveUntilMs,
          nowMs: () => this.nowMs(),
          fetchImpl: this.deps.fetchImpl,
        }
      );
      if (removed.ok) {
        await this.rememberReaction(capabilityToken, "cleared");
        return;
      }
      const reason = publicReactionReason(removed.error);
      await this.rememberReaction(capabilityToken, "added", {
        reactionId: current.reactionId,
        messageId: current.reactionMessageId ?? current.messageId,
        error: reason,
      });
      this.logReaction("delete_failed", reason, removed.feishuCode);
    } catch {
      this.logReaction("delete_failed", "store_error");
    }
  }

  private async rememberReaction(
    capabilityToken: string,
    state: NonNullable<RelayContext["reactionState"]>,
    details?: { reactionId?: string; messageId?: string; error?: string }
  ): Promise<boolean> {
    try {
      await this.deps.store.setReaction(capabilityToken, state, details);
      return true;
    } catch {
      this.logReaction("store_failed", "store_error");
      return false;
    }
  }

  private logReaction(
    action: string,
    reason: string,
    feishuCode?: number,
    diagnostic?: ReactionIdDiagnostic
  ): void {
    console.log(
      safeJsonForLog({
        msg: "feishu_reaction",
        action,
        reason: publicReactionReason(reason),
        feishu_code: typeof feishuCode === "number" ? feishuCode : undefined,
        ...(diagnostic
          ? {
              reaction_id_length: diagnostic.id_length,
              reaction_id_type: diagnostic.id_type,
              reaction_id_has_non_safe_charset: diagnostic.has_non_safe_charset,
              reaction_data_keys: diagnostic.data_keys,
            }
          : {}),
      })
    );
  }
}

const PUBLIC_REPLY_ERRORS = new Set([
  "feishu_egress_not_configured",
  "feishu_reply_target_invalid",
  "feishu_direct_target_invalid",
  "feishu_token_failed",
  "feishu_api_error",
  "feishu_rate_limited",
  "feishu_reply_unknown",
  "feishu_bot_not_in_group",
  "feishu_no_availability",
  "feishu_user_stopped_bot",
  "live_window_closed",
  "empty_text",
  "text_too_long",
  "invalid_format",
  "feishu_image_rejected",
  "feishu_image_upload_failed",
  "feishu_image_permission",
  "binding_not_found",
  "use_feishu_send_reply",
  "invalid_idempotency_key",
  "target_required",
  "target_not_found",
  "target_ambiguous",
  "target_invalid",
  "direct_rate_limited",
  "owner_code_blocked",
  "unexpected_recipient_field",
  "turn_declined",
  "feishu_contact_permission",
  "feishu_contact_scope_too_large",
  "feishu_chat_list_permission",
  "feishu_chat_list_too_large",
]);

const REACTION_WAIT_MS = 8_000;

function publicReactionReason(error: string | undefined): string {
  if (error && /^[a-z0-9_]{1,64}$/.test(error)) return error;
  return "feishu_api_error";
}

function publicReplyError(error: string | undefined): string {
  if (error && PUBLIC_REPLY_ERRORS.has(error)) return error;
  return "feishu_api_error";
}

function normalizeIdempotencyKey(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) < 32) return undefined;
  }
  return trimmed;
}
