import Database from "better-sqlite3";
import type { DispatchRecord, OutboundSendRecord, RelayContext } from "../types.js";
import type { OutboundClaim, RelayStore } from "./relay-store.js";

function conversationKey(
  bindingId: string,
  chatId: string,
  senderOpenId: string,
  rootId?: string
): string {
  const thread = rootId ?? "root";
  return `${bindingId}:${chatId}:${thread}:${senderOpenId}`;
}

export class SqliteRelayStore implements RelayStore {
  private readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS relay_context (
        capability_token TEXT PRIMARY KEY,
        ctx_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbound_dedup (
        dedup_key TEXT PRIMARY KEY,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dispatch_records (
        idempotency_key TEXT PRIMARY KEY,
        record_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbound_records (
        idempotency_key TEXT PRIMARY KEY,
        record_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversation_turns (
        conv_key TEXT PRIMARY KEY,
        turns_json TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  putContext(ctx: RelayContext): void {
    this.db
      .prepare("INSERT OR REPLACE INTO relay_context (capability_token, ctx_json) VALUES (?, ?)")
      .run(ctx.capabilityToken, JSON.stringify(ctx));
  }

  getContext(token: string, nowMs: number): RelayContext | undefined {
    const row = this.db
      .prepare("SELECT ctx_json FROM relay_context WHERE capability_token = ?")
      .get(token) as { ctx_json: string } | undefined;
    if (!row) return undefined;
    const ctx = JSON.parse(row.ctx_json) as RelayContext;
    if (ctx.expiresAtMs <= nowMs) {
      this.deleteContext(token);
      return undefined;
    }
    return ctx;
  }

  deleteContext(token: string): void {
    this.db.prepare("DELETE FROM relay_context WHERE capability_token = ?").run(token);
  }

  markReplyCompleted(capabilityToken: string, nowMs: number): boolean {
    const ctx = this.getContext(capabilityToken, nowMs);
    if (!ctx || ctx.replyCompleted) return false;
    ctx.replyCompleted = true;
    this.putContext(ctx);
    return true;
  }

  appendTurn(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId: string | undefined,
    turn: { role: "user" | "assistant"; text: string }
  ): void {
    const key = conversationKey(bindingId, chatId, senderOpenId, rootId);
    const row = this.db
      .prepare("SELECT turns_json FROM conversation_turns WHERE conv_key = ?")
      .get(key) as { turns_json: string } | undefined;
    const list: string[] = row ? (JSON.parse(row.turns_json) as string[]) : [];
    list.push(`${turn.role}:${turn.text}`);
    if (list.length > 40) list.splice(0, list.length - 40);
    this.db
      .prepare("INSERT OR REPLACE INTO conversation_turns (conv_key, turns_json) VALUES (?, ?)")
      .run(key, JSON.stringify(list));
  }

  getTurns(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId?: string
  ): string[] {
    const key = conversationKey(bindingId, chatId, senderOpenId, rootId);
    const row = this.db
      .prepare("SELECT turns_json FROM conversation_turns WHERE conv_key = ?")
      .get(key) as { turns_json: string } | undefined;
    return row ? [...(JSON.parse(row.turns_json) as string[])] : [];
  }

  popLastTurn(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId: string | undefined,
    role: "user" | "assistant"
  ): void {
    const key = conversationKey(bindingId, chatId, senderOpenId, rootId);
    const row = this.db
      .prepare("SELECT turns_json FROM conversation_turns WHERE conv_key = ?")
      .get(key) as { turns_json: string } | undefined;
    if (!row) return;
    const list = JSON.parse(row.turns_json) as string[];
    if (!list.length) return;
    const last = list[list.length - 1];
    if (last.startsWith(`${role}:`)) list.pop();
    this.db
      .prepare("INSERT OR REPLACE INTO conversation_turns (conv_key, turns_json) VALUES (?, ?)")
      .run(key, JSON.stringify(list));
  }

  releaseInboundDedup(key: string): void {
    this.db.prepare("DELETE FROM inbound_dedup WHERE dedup_key = ?").run(key);
  }

  markInboundOnce(key: string, ttlMs: number, nowMs: number): boolean {
    this.pruneDedup(nowMs);
    const existing = this.db
      .prepare("SELECT dedup_key FROM inbound_dedup WHERE dedup_key = ?")
      .get(key);
    if (existing) return false;
    this.db
      .prepare("INSERT INTO inbound_dedup (dedup_key, expires_at_ms) VALUES (?, ?)")
      .run(key, nowMs + ttlMs);
    return true;
  }

  recordDispatch(record: DispatchRecord): void {
    this.db
      .prepare("INSERT OR REPLACE INTO dispatch_records (idempotency_key, record_json) VALUES (?, ?)")
      .run(record.idempotencyKey, JSON.stringify(record));
  }

  getDispatch(key: string): DispatchRecord | undefined {
    const row = this.db
      .prepare("SELECT record_json FROM dispatch_records WHERE idempotency_key = ?")
      .get(key) as { record_json: string } | undefined;
    return row ? (JSON.parse(row.record_json) as DispatchRecord) : undefined;
  }

  tryClaimOutbound(record: OutboundSendRecord): OutboundClaim {
    const ctxRow = this.db
      .prepare("SELECT ctx_json FROM relay_context WHERE capability_token = ?")
      .get(record.capabilityToken) as { ctx_json: string } | undefined;
    if (ctxRow) {
      const ctx = JSON.parse(ctxRow.ctx_json) as RelayContext;
      if (ctx.replyCompleted) return "capability_consumed";
    }

    const priorRow = this.db
      .prepare("SELECT record_json FROM outbound_records WHERE idempotency_key = ?")
      .get(record.idempotencyKey) as { record_json: string } | undefined;
    if (priorRow) {
      const prior = JSON.parse(priorRow.record_json) as OutboundSendRecord;
      if (prior.status === "pending") return "in_flight";
      if (prior.status === "failed") {
        this.recordOutbound({ ...record, status: "pending" });
        return "claimed";
      }
      return "duplicate";
    }
    this.recordOutbound({ ...record, status: "pending" });
    return "claimed";
  }

  recordOutbound(record: OutboundSendRecord): void {
    this.db
      .prepare("INSERT OR REPLACE INTO outbound_records (idempotency_key, record_json) VALUES (?, ?)")
      .run(record.idempotencyKey, JSON.stringify(record));
  }

  getOutbound(key: string): OutboundSendRecord | undefined {
    const row = this.db
      .prepare("SELECT record_json FROM outbound_records WHERE idempotency_key = ?")
      .get(key) as { record_json: string } | undefined;
    return row ? (JSON.parse(row.record_json) as OutboundSendRecord) : undefined;
  }

  private pruneDedup(nowMs: number): void {
    this.db.prepare("DELETE FROM inbound_dedup WHERE expires_at_ms <= ?").run(nowMs);
  }
}