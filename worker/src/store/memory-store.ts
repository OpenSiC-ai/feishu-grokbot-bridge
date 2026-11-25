import type { DispatchRecord, OutboundSendRecord, RelayContext } from "../types";
import type { OutboundClaim, RelayStore } from "./relay-store";

/** In-memory store for worker unit tests (canonical semantics). */
export class MemoryRelayStore implements RelayStore {
  private capabilities = new Map<string, RelayContext>();
  private inboundDedup = new Map<string, number>();
  private dispatchByKey = new Map<string, DispatchRecord>();
  private outboundByKey = new Map<string, OutboundSendRecord>();
  private conversationTurn = new Map<string, string[]>();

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

  async getContext(token: string, nowMs: number): Promise<RelayContext | undefined> {
    const ctx = this.capabilities.get(token);
    if (!ctx || ctx.expiresAtMs <= nowMs) {
      this.capabilities.delete(token);
      return undefined;
    }
    return ctx;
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
    this.capabilities.set(capabilityToken, ctx);
    return true;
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
}