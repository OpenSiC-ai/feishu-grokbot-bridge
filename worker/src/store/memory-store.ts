import { directHourBucket } from "../lib/id";
import type { KnownDirectTarget, OpenInboundConversation } from "../relay/direct-target";
import type { DispatchRecord, OutboundSendRecord, RelayContext, StoredInboundImage } from "../types";
import { timingSafeEqualString } from "../feishu/crypto";
import {
  shouldKeepExpiredForNotice,
  timeoutNoticeDue,
  type BindingOwnerChallenge,
  type DirectOutboundClaim,
  type DirectOutboundRecord,
  type OutboundClaim,
  type RelayStore,
  type StatusNoticeKind,
  type TaskPatrolSnapshot,
} from "./relay-store";
import { NOTICE_CLAIM_MS } from "../relay/status-notice";

/** In-memory store for worker unit tests (canonical semantics). */
export class MemoryRelayStore implements RelayStore {
  private capabilities = new Map<string, RelayContext>();
  private inboundDedup = new Map<string, number>();
  private dispatchByKey = new Map<string, DispatchRecord>();
  private outboundByKey = new Map<string, OutboundSendRecord>();
  private conversationTurn = new Map<string, string[]>();
  private knownDirect = new Map<string, KnownDirectTarget>();
  private directOutbound = new Map<string, DirectOutboundRecord>();
  private directHourly = new Map<string, number>();
  private directBeats = new Map<string, number[]>();
  private owners = new Map<string, { openId: string; boundAtMs: number; updatedAtMs: number }>();
  private ownerChallenges = new Map<string, BindingOwnerChallenge>();
  private taskPatrol = new Map<string, TaskPatrolSnapshot>();

  conversationKey(bindingId: string, chatId: string, senderOpenId: string, rootId?: string): string {
    return `${bindingId}:${chatId}:${rootId ?? "root"}:${senderOpenId}`;
  }

  async putContext(ctx: RelayContext): Promise<void> {
    this.capabilities.set(ctx.capabilityToken, ctx);
  }

  async setReaction(
    capabilityToken: string,
    state: NonNullable<RelayContext["reactionState"]>,
    details?: { reactionId?: string; messageId?: string; error?: string }
  ): Promise<void> {
    const ctx = this.capabilities.get(capabilityToken);
    if (!ctx) return;
    ctx.reactionState = state;
    if (details) {
      ctx.reactionId = details.reactionId;
      ctx.reactionMessageId = details.messageId;
      ctx.reactionError = details.error;
    } else if (state === "cleared") {
      ctx.reactionError = undefined;
    }
    this.capabilities.set(capabilityToken, ctx);
  }

  async setInboundImages(capabilityToken: string, images: StoredInboundImage[]): Promise<void> {
    const ctx = this.capabilities.get(capabilityToken);
    if (!ctx) return;
    ctx.inboundImages = images.length ? images : undefined;
    this.capabilities.set(capabilityToken, ctx);
  }

  async getContext(token: string, nowMs: number): Promise<RelayContext | undefined> {
    const ctx = this.capabilities.get(token);
    if (!ctx) return undefined;
    if (ctx.expiresAtMs <= nowMs) {
      if (!shouldKeepExpiredForNotice(ctx, nowMs)) this.capabilities.delete(token);
      return undefined;
    }
    return ctx;
  }

  async getContextAny(token: string): Promise<RelayContext | undefined> {
    return this.capabilities.get(token);
  }

  async getContextByCorrelation(correlationId: string, nowMs: number): Promise<RelayContext | undefined> {
    for (const ctx of this.capabilities.values()) {
      if (ctx.correlationId === correlationId) return this.getContext(ctx.capabilityToken, nowMs);
    }
    return undefined;
  }

  async deleteContext(token: string): Promise<void> {
    this.capabilities.delete(token);
  }

  async markReplyCompleted(capabilityToken: string, nowMs: number): Promise<boolean> {
    const ctx = await this.getContext(capabilityToken, nowMs);
    if (!ctx || ctx.replyCompleted) return false;
    ctx.replyCompleted = true;
    ctx.turnOutcome = "replied";
    this.capabilities.set(capabilityToken, ctx);
    return true;
  }

  async claimSilence(capabilityToken: string, nowMs: number): Promise<boolean> {
    const ctx = this.capabilities.get(capabilityToken);
    if (!ctx || ctx.expiresAtMs <= nowMs || ctx.replyCompleted) return false;
    if ((ctx.turnOutcome ?? "open") !== "open") return false;
    ctx.turnOutcome = "silent";
    return true;
  }

  async listDueTimeoutTokens(nowMs: number, limit: number): Promise<string[]> {
    const tokens: string[] = [];
    for (const ctx of this.capabilities.values()) {
      if (!timeoutNoticeDue(ctx, nowMs)) continue;
      tokens.push(ctx.capabilityToken);
      if (tokens.length >= limit) break;
    }
    return tokens;
  }

  async claimNotice(
    capabilityToken: string,
    kind: StatusNoticeKind,
    nowMs: number
  ): Promise<RelayContext | undefined> {
    const ctx = this.capabilities.get(capabilityToken);
    if (!ctx || ctx.replyCompleted || (ctx.turnOutcome ?? "open") !== "open") return undefined;
    const notice = ctx.statusNotice ?? "none";
    if (notice === "timeout" || notice === "wake") return undefined;
    if (notice === "claiming" && (ctx.noticeClaimMs ?? 0) > nowMs - NOTICE_CLAIM_MS) return undefined;
    if (kind === "timeout" && !timeoutNoticeDue({ ...ctx, statusNotice: notice === "claiming" ? "claiming" : "none" }, nowMs)) {
      return undefined;
    }
    if (kind === "wake" && (ctx.reactionState ?? "none") === "none") return undefined;
    ctx.statusNotice = "claiming";
    ctx.noticeClaimMs = nowMs;
    return ctx;
  }

  async settleNotice(capabilityToken: string, notice: "none" | StatusNoticeKind): Promise<void> {
    const ctx = this.capabilities.get(capabilityToken);
    if (!ctx) return;
    ctx.statusNotice = notice;
    if (notice === "none") ctx.noticeClaimMs = undefined;
  }

  async appendTurn(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId: string | undefined,
    turn: { role: "user" | "assistant"; text: string }
  ): Promise<void> {
    const key = this.conversationKey(bindingId, chatId, senderOpenId, rootId);
    const list = this.conversationTurn.get(key) ?? [];
    list.push(`${turn.role}:${turn.text}`);
    if (list.length > 40) list.splice(0, list.length - 40);
    this.conversationTurn.set(key, list);
  }

  async getTurns(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId?: string
  ): Promise<string[]> {
    return [...(this.conversationTurn.get(this.conversationKey(bindingId, chatId, senderOpenId, rootId)) ?? [])];
  }

  async popLastTurn(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId: string | undefined,
    role: "user" | "assistant"
  ): Promise<void> {
    const key = this.conversationKey(bindingId, chatId, senderOpenId, rootId);
    const list = this.conversationTurn.get(key);
    if (!list?.length) return;
    if (list[list.length - 1]?.startsWith(`${role}:`)) list.pop();
  }

  async markInboundOnce(key: string, ttlMs: number, nowMs: number): Promise<boolean> {
    this.pruneDedup(nowMs);
    if (this.inboundDedup.has(key)) return false;
    this.inboundDedup.set(key, nowMs + ttlMs);
    return true;
  }

  async releaseInboundDedup(key: string): Promise<void> {
    this.inboundDedup.delete(key);
  }

  async recordDispatch(record: DispatchRecord): Promise<void> {
    this.dispatchByKey.set(record.idempotencyKey, record);
  }

  async getDispatch(key: string): Promise<DispatchRecord | undefined> {
    return this.dispatchByKey.get(key);
  }

  async tryClaimOutbound(record: OutboundSendRecord): Promise<OutboundClaim> {
    const ctx = this.capabilities.get(record.capabilityToken);
    if (ctx?.replyCompleted) return "capability_consumed";
    const prior = this.outboundByKey.get(record.idempotencyKey);
    if (prior) {
      if (prior.status === "pending") {
        if (record.atMs - prior.atMs < 60_000) return "in_flight";
        return "unknown_outcome";
      }
      if (prior.status === "unknown") return "unknown_outcome";
      if (prior.status === "failed") {
        this.outboundByKey.set(record.idempotencyKey, { ...record, status: "pending" });
        return "claimed";
      }
      return "duplicate";
    }
    this.outboundByKey.set(record.idempotencyKey, { ...record, status: "pending" });
    return "claimed";
  }

  async recordOutbound(record: OutboundSendRecord): Promise<void> {
    this.outboundByKey.set(record.idempotencyKey, record);
  }

  async getOutbound(key: string): Promise<OutboundSendRecord | undefined> {
    return this.outboundByKey.get(key);
  }

  private pruneDedup(nowMs: number): void {
    for (const [k, exp] of this.inboundDedup) {
      if (exp <= nowMs) this.inboundDedup.delete(k);
    }
  }

  async upsertKnownDirectTarget(target: KnownDirectTarget): Promise<void> {
    const key = `${target.bindingId}:${target.kind}:${target.receiveId}`;
    const prior = this.knownDirect.get(key);
    const displayName = target.displayName?.trim() || prior?.displayName;
    this.knownDirect.set(key, {
      ...target,
      displayName: displayName || undefined,
      chatId: target.chatId || prior?.chatId,
    });
  }

  async listKnownDirectTargets(bindingId: string): Promise<KnownDirectTarget[]> {
    return [...this.knownDirect.values()].filter((item) => item.bindingId === bindingId);
  }

  async hasOpenInboundCapability(bindingId: string, nowMs: number): Promise<boolean> {
    return (await this.listOpenInboundConversations(bindingId, nowMs)).length > 0;
  }

  async listOpenInboundConversations(bindingId: string, nowMs: number): Promise<OpenInboundConversation[]> {
    const open: OpenInboundConversation[] = [];
    for (const ctx of this.capabilities.values()) {
      if (
        ctx.bindingId === bindingId &&
        ctx.relayKind !== "task" &&
        ctx.relayKind !== "tasklist" &&
        !ctx.replyCompleted &&
        (ctx.turnOutcome ?? "open") === "open" &&
        ctx.expiresAtMs > nowMs
      ) {
        open.push({ chatId: ctx.chatId, chatKind: ctx.chatKind, senderOpenId: ctx.senderOpenId });
      }
    }
    return open;
  }

  async tryClaimDirectOutbound(record: DirectOutboundRecord): Promise<DirectOutboundClaim> {
    const prior = this.directOutbound.get(record.idempotencyKey);
    if (prior) {
      if (prior.status === "pending") {
        if (record.atMs - prior.atMs < 60_000) return "in_flight";
        return "unknown_outcome";
      }
      if (prior.status === "unknown") return "unknown_outcome";
      if (prior.status === "failed") {
        this.directOutbound.set(record.idempotencyKey, { ...record, status: "pending" });
        return "claimed";
      }
      return "duplicate";
    }
    this.directOutbound.set(record.idempotencyKey, { ...record, status: "pending" });
    return "claimed";
  }

  async recordDirectOutbound(record: DirectOutboundRecord): Promise<void> {
    this.directOutbound.set(record.idempotencyKey, record);
  }

  async getDirectOutbound(key: string): Promise<DirectOutboundRecord | undefined> {
    return this.directOutbound.get(key);
  }

  async reserveDirectHourly(bindingId: string, nowMs: number, limit: number): Promise<boolean> {
    const key = `${bindingId}:${directHourBucket(nowMs)}`;
    const current = this.directHourly.get(key) ?? 0;
    if (current >= limit) return false;
    this.directHourly.set(key, current + 1);
    return true;
  }

  async releaseDirectHourly(bindingId: string, nowMs: number): Promise<void> {
    const key = `${bindingId}:${directHourBucket(nowMs)}`;
    const current = this.directHourly.get(key) ?? 0;
    if (current <= 1) this.directHourly.delete(key);
    else this.directHourly.set(key, current - 1);
  }

  async countDirectBeats(bindingId: string, receiveKey: string, sinceMs: number, nowMs: number): Promise<number> {
    const key = `${bindingId}:${receiveKey}`;
    const beats = (this.directBeats.get(key) ?? []).filter((at) => at >= sinceMs && at <= nowMs);
    this.directBeats.set(key, beats);
    return beats.length;
  }

  async addDirectBeat(bindingId: string, receiveKey: string, atMs: number): Promise<void> {
    const key = `${bindingId}:${receiveKey}`;
    const beats = this.directBeats.get(key) ?? [];
    beats.push(atMs);
    this.directBeats.set(
      key,
      beats.filter((at) => at >= atMs - 2_000)
    );
  }

  async getBindingOwner(bindingId: string): Promise<string | undefined> {
    return this.owners.get(bindingId)?.openId;
  }

  async setBindingOwner(bindingId: string, ownerOpenId: string, nowMs: number): Promise<void> {
    const prior = this.owners.get(bindingId);
    this.owners.set(bindingId, {
      openId: ownerOpenId,
      boundAtMs: prior?.boundAtMs ?? nowMs,
      updatedAtMs: nowMs,
    });
  }

  async getOwnerChallenge(bindingId: string): Promise<BindingOwnerChallenge | undefined> {
    const row = this.ownerChallenges.get(bindingId);
    return row ? { ...row } : undefined;
  }

  async putOwnerChallenge(challenge: BindingOwnerChallenge): Promise<void> {
    this.ownerChallenges.set(challenge.bindingId, { ...challenge });
  }

  async consumeOwnerChallenge(bindingId: string, code: string, nowMs: number): Promise<boolean> {
    const row = this.ownerChallenges.get(bindingId);
    if (!row || row.state !== "open" || row.expiresAtMs <= nowMs || !timingSafeEqualString(row.code, code)) return false;
    row.state = "consumed";
    return true;
  }

  async recordOwnerCodeFailure(
    bindingId: string,
    nowMs: number,
    maxAttempts: number
  ): Promise<"wrong" | "locked" | "closed"> {
    const row = this.ownerChallenges.get(bindingId);
    if (!row || row.state !== "open" || row.expiresAtMs <= nowMs) return "closed";
    row.attempts += 1;
    if (row.attempts >= maxAttempts) {
      row.state = "locked";
      return "locked";
    }
    return "wrong";
  }

  async tasklistPatrolReady(): Promise<boolean> {
    return true;
  }

  async listTaskPatrolSnapshots(bindingId: string): Promise<TaskPatrolSnapshot[]> {
    return [...this.taskPatrol.values()].filter((row) => row.bindingId === bindingId).map((row) => ({ ...row }));
  }

  async getTaskPatrolSnapshot(bindingId: string, taskGuid: string): Promise<TaskPatrolSnapshot | undefined> {
    const row = this.taskPatrol.get(`${bindingId}\u0000${taskGuid}`);
    return row ? { ...row } : undefined;
  }

  async upsertTaskPatrolSnapshot(row: TaskPatrolSnapshot): Promise<void> {
    this.taskPatrol.set(`${row.bindingId}\u0000${row.taskGuid}`, { ...row });
  }
}
