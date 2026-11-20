import type { DispatchRecord, OutboundSendRecord, RelayContext } from "../types.js";

type DedupEntry = { atMs: number };

/**
 * Process-local store. Suitable for single-instance dev/tests only.
 * Production needs external KV with the same key semantics.
 */
export class MemoryRelayStore {
  private capabilities = new Map<string, RelayContext>();
  private inboundDedup = new Map<string, DedupEntry>();
  private dispatchByKey = new Map<string, DispatchRecord>();
  private outboundByKey = new Map<string, OutboundSendRecord>();
  private conversationTurn = new Map<string, string[]>();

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

  conversationKey(bindingId: string, chatId: string): string {
    return `${bindingId}:${chatId}`;
  }

  appendTurn(bindingId: string, chatId: string, turn: { role: "user" | "assistant"; text: string }): void {
    const key = this.conversationKey(bindingId, chatId);
    const list = this.conversationTurn.get(key) ?? [];
    list.push(`${turn.role}:${turn.text}`);
    if (list.length > 40) list.splice(0, list.length - 40);
    this.conversationTurn.set(key, list);
  }

  getTurns(bindingId: string, chatId: string): string[] {
    return [...(this.conversationTurn.get(this.conversationKey(bindingId, chatId)) ?? [])];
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

  recordOutbound(record: OutboundSendRecord): void {
    this.outboundByKey.set(record.idempotencyKey, record);
  }

  getOutbound(key: string): OutboundSendRecord | undefined {
    return this.outboundByKey.get(key);
  }

  /** Tests only: most recently inserted capability token. */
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