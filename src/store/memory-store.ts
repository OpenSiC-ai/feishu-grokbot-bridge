import type { DispatchRecord, OutboundSendRecord, RelayContext } from "../types.js";
import type { OutboundClaim, RelayStore } from "./relay-store.js";

type DedupEntry = { atMs: number };

/** In-memory store for unit tests only (production uses SqliteRelayStore). */
export class MemoryRelayStore implements RelayStore {
  private capabilities = new Map<string, RelayContext>();
  private inboundDedup = new Map<string, DedupEntry>();
  private dispatchByKey = new Map<string, DispatchRecord>();
  private outboundByKey = new Map<string, OutboundSendRecord>();
  private conversationTurn = new Map<string, string[]>();

  close(): void {
    this.capabilities.clear();
  }

  putContext(ctx: RelayContext): void {
    this.capabilities.set(ctx.capabilityToken, ctx);
  }

  getContext(token: string, nowMs: number): RelayContext | undefined {
    const ctx = this.capabilities.get(token);
    if (!ctx) return undefined;
    if (ctx.expiresAtMs <= nowMs) {
      this.capabilities.delete(token);
      return undefined;
    }
    return ctx;
  }

  deleteContext(token: string): void {
    this.capabilities.delete(token);
  }

  markReplyCompleted(capabilityToken: string, nowMs: number): boolean {
    const ctx = this.getContext(capabilityToken, nowMs);
    if (!ctx || ctx.replyCompleted) return false;
    ctx.replyCompleted = true;
    this.capabilities.set(capabilityToken, ctx);
    return true;
  }

  conversationKey(bindingId: string, chatId: string, senderOpenId: string, rootId?: string): string {
    const thread = rootId ?? "root";
    return `${bindingId}:${chatId}:${thread}:${senderOpenId}`;
  }

  appendTurn(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId: string | undefined,
    turn: { role: "user" | "assistant"; text: string }
  ): void {
    const key = this.conversationKey(bindingId, chatId, senderOpenId, rootId);
    const list = this.conversationTurn.get(key) ?? [];
    list.push(`${turn.role}:${turn.text}`);
    if (list.length > 40) list.splice(0, list.length - 40);
    this.conversationTurn.set(key, list);
  }

  getTurns(bindingId: string, chatId: string, senderOpenId: string, rootId?: string): string[] {
    return [
      ...(this.conversationTurn.get(this.conversationKey(bindingId, chatId, senderOpenId, rootId)) ?? []),
    ];
  }

  popLastTurn(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId: string | undefined,
    role: "user" | "assistant"
  ): void {
    const key = this.conversationKey(bindingId, chatId, senderOpenId, rootId);
    const list = this.conversationTurn.get(key);
    if (!list?.length) return;
    const last = list[list.length - 1];
    if (last.startsWith(`${role}:`)) list.pop();
  }

  releaseInboundDedup(key: string): void {
    this.inboundDedup.delete(key);
  }

  markInboundOnce(key: string, ttlMs: number, nowMs: number): boolean {
    this.pruneDedup(nowMs);
    if (this.inboundDedup.has(key)) return false;
    this.inboundDedup.set(key, { atMs: nowMs + ttlMs });
    return true;
  }

  recordDispatch(record: DispatchRecord): void {
    this.dispatchByKey.set(record.idempotencyKey, record);
  }

  getDispatch(key: string): DispatchRecord | undefined {
    return this.dispatchByKey.get(key);
  }

  tryClaimOutbound(record: OutboundSendRecord): OutboundClaim {
    const ctx = this.capabilities.get(record.capabilityToken);
    if (ctx?.replyCompleted) return "capability_consumed";
    const prior = this.outboundByKey.get(record.idempotencyKey);
    if (prior) {
      if (prior.status === "pending") return "in_flight";
      if (prior.status === "failed") {
        this.outboundByKey.set(record.idempotencyKey, { ...record, status: "pending" });
        return "claimed";
      }
      return "duplicate";
    }
    this.outboundByKey.set(record.idempotencyKey, { ...record, status: "pending" });
    return "claimed";
  }

  recordOutbound(record: OutboundSendRecord): void {
    this.outboundByKey.set(record.idempotencyKey, record);
  }

  getOutbound(key: string): OutboundSendRecord | undefined {
    return this.outboundByKey.get(key);
  }

  latestCapabilityTokenForTests(): string | undefined {
    const tokens = [...this.capabilities.keys()];
    return tokens[tokens.length - 1];
  }

  private pruneDedup(nowMs: number): void {
    for (const [k, v] of this.inboundDedup) {
      if (v.atMs <= nowMs) this.inboundDedup.delete(k);
    }
  }
}