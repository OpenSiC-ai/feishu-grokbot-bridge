import { directHourBucket } from "../lib/id";
import type { KnownDirectTarget, OpenInboundConversation } from "../relay/direct-target";
import type { DispatchRecord, OutboundSendRecord, RelayContext } from "../types";
import type { DirectOutboundClaim, DirectOutboundRecord, OutboundClaim, RelayStore } from "./relay-store";

function rowToContext(row: Record<string, unknown>): RelayContext {
  return {
    capabilityToken: String(row.capability_token),
    correlationId: row.correlation_id ? String(row.correlation_id) : undefined,
    bindingId: String(row.binding_id),
    feishuAppId: String(row.feishu_app_id),
    grokBotId: row.grok_bot_id ? String(row.grok_bot_id) : undefined,
    chatId: String(row.chat_id),
    chatKind: row.chat_kind === "p2p" ? "p2p" : "group",
    messageId: String(row.message_id),
    rootId: row.root_id ? String(row.root_id) : undefined,
    parentId: row.parent_id ? String(row.parent_id) : undefined,
    senderOpenId: String(row.sender_open_id),
    tenantKey: row.tenant_key ? String(row.tenant_key) : undefined,
    userText: String(row.user_text),
    createdAtMs: Number(row.created_at_ms),
    expiresAtMs: Number(row.expires_at_ms),
    mentionedBot: Boolean(row.mentioned_bot),
    replyCompleted: Boolean(row.reply_completed),
    reactionId: row.reaction_id ? String(row.reaction_id) : undefined,
    reactionMessageId: row.reaction_message_id ? String(row.reaction_message_id) : undefined,
    reactionState: reactionState(row.reaction_state),
    reactionError: row.reaction_error ? String(row.reaction_error) : undefined,
  };
}

function reactionState(value: unknown): RelayContext["reactionState"] {
  if (
    value === "pending" ||
    value === "added" ||
    value === "failed" ||
    value === "uncertain" ||
    value === "cleared"
  ) {
    return value;
  }
  return "none";
}

export class D1RelayStore implements RelayStore {
  constructor(private readonly db: D1Database) {}

  conversationKey(bindingId: string, chatId: string, senderOpenId: string, rootId?: string): string {
    return `${bindingId}:${chatId}:${rootId ?? "root"}:${senderOpenId}`;
  }

  async putContext(ctx: RelayContext): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR REPLACE INTO capabilities (
          capability_token, correlation_id, binding_id, feishu_app_id, grok_bot_id, chat_id, chat_kind,
          message_id, root_id, parent_id, sender_open_id, tenant_key, user_text,
          mentioned_bot, created_at_ms, expires_at_ms, reply_completed
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .bind(
        ctx.capabilityToken,
        ctx.correlationId ?? null,
        ctx.bindingId,
        ctx.feishuAppId,
        ctx.grokBotId ?? null,
        ctx.chatId,
        ctx.chatKind,
        ctx.messageId,
        ctx.rootId ?? null,
        ctx.parentId ?? null,
        ctx.senderOpenId,
        ctx.tenantKey ?? null,
        ctx.userText,
        ctx.mentionedBot ? 1 : 0,
        ctx.createdAtMs,
        ctx.expiresAtMs,
        ctx.replyCompleted ? 1 : 0
      )
      .run();
  }

  async setReaction(
    capabilityToken: string,
    state: NonNullable<RelayContext["reactionState"]>,
    details?: { reactionId?: string; messageId?: string; error?: string }
  ): Promise<void> {
    if (details) {
      await this.db
        .prepare(
          `UPDATE capabilities
           SET reaction_state = ?, reaction_id = ?, reaction_message_id = ?, reaction_error = ?
           WHERE capability_token = ?`
        )
        .bind(state, details.reactionId ?? null, details.messageId ?? null, details.error ?? null, capabilityToken)
        .run();
      return;
    }
    await this.db
      .prepare(
        `UPDATE capabilities
         SET reaction_state = ?, reaction_error = CASE WHEN ? = 'cleared' THEN NULL ELSE reaction_error END
         WHERE capability_token = ?`
      )
      .bind(state, state, capabilityToken)
      .run();
  }

  async getContext(token: string, nowMs: number): Promise<RelayContext | undefined> {
    const row = await this.db.prepare(`SELECT * FROM capabilities WHERE capability_token = ?`).bind(token).first();
    if (!row) return undefined;
    const rec = row as Record<string, unknown>;
    if (Number(rec.expires_at_ms) <= nowMs) {
      await this.deleteContext(token);
      return undefined;
    }
    return rowToContext(rec);
  }

  async getContextByCorrelation(correlationId: string, nowMs: number): Promise<RelayContext | undefined> {
    const row = await this.db
      .prepare(`SELECT * FROM capabilities WHERE correlation_id = ? ORDER BY created_at_ms DESC LIMIT 1`)
      .bind(correlationId)
      .first();
    if (!row) return undefined;
    const rec = row as Record<string, unknown>;
    if (Number(rec.expires_at_ms) <= nowMs) return undefined;
    return rowToContext(rec);
  }

  async deleteContext(token: string): Promise<void> {
    await this.db.prepare(`DELETE FROM capabilities WHERE capability_token = ?`).bind(token).run();
  }

  async markReplyCompleted(capabilityToken: string, nowMs: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE capabilities SET reply_completed = 1 WHERE capability_token = ? AND reply_completed = 0 AND expires_at_ms > ?`
      )
      .bind(capabilityToken, nowMs)
      .run();
    return (res.meta.changes ?? 0) === 1;
  }

  async appendTurn(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId: string | undefined,
    turn: { role: "user" | "assistant"; text: string }
  ): Promise<void> {
    const scopeKey = this.conversationKey(bindingId, chatId, senderOpenId, rootId);
    const maxRow = await this.db
      .prepare(`SELECT MAX(seq) AS m FROM conversation_turns WHERE scope_key = ?`)
      .bind(scopeKey)
      .first<{ m: number | null }>();
    const next = (maxRow?.m ?? -1) + 1;
    await this.db
      .prepare(`INSERT INTO conversation_turns (scope_key, seq, turn_line) VALUES (?,?,?)`)
      .bind(scopeKey, next, `${turn.role}:${turn.text}`)
      .run();
    const countRow = await this.db
      .prepare(`SELECT COUNT(*) AS c FROM conversation_turns WHERE scope_key = ?`)
      .bind(scopeKey)
      .first<{ c: number }>();
    if ((countRow?.c ?? 0) > 40) {
      await this.db
        .prepare(
          `DELETE FROM conversation_turns WHERE scope_key = ?1 AND seq NOT IN (
            SELECT seq FROM conversation_turns WHERE scope_key = ?1 ORDER BY seq DESC LIMIT 40
          )`
        )
        .bind(scopeKey)
        .run();
    }
  }

  async getTurns(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId?: string
  ): Promise<string[]> {
    const scopeKey = this.conversationKey(bindingId, chatId, senderOpenId, rootId);
    const { results } = await this.db
      .prepare(`SELECT turn_line FROM conversation_turns WHERE scope_key = ? ORDER BY seq ASC`)
      .bind(scopeKey)
      .all<{ turn_line: string }>();
    return (results ?? []).map((r) => r.turn_line);
  }

  async popLastTurn(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId: string | undefined,
    role: "user" | "assistant"
  ): Promise<void> {
    const scopeKey = this.conversationKey(bindingId, chatId, senderOpenId, rootId);
    const row = await this.db
      .prepare(`SELECT seq, turn_line FROM conversation_turns WHERE scope_key = ? ORDER BY seq DESC LIMIT 1`)
      .bind(scopeKey)
      .first<{ seq: number; turn_line: string }>();
    if (!row?.turn_line.startsWith(`${role}:`)) return;
    await this.db.prepare(`DELETE FROM conversation_turns WHERE scope_key = ? AND seq = ?`).bind(scopeKey, row.seq).run();
  }

  async markInboundOnce(key: string, ttlMs: number, nowMs: number): Promise<boolean> {
    await this.db.prepare(`DELETE FROM inbound_dedup WHERE expires_at_ms <= ?`).bind(nowMs).run();
    const res = await this.db
      .prepare(`INSERT OR IGNORE INTO inbound_dedup (dedup_key, expires_at_ms) VALUES (?, ?)`)
      .bind(key, nowMs + ttlMs)
      .run();
    return (res.meta.changes ?? 0) === 1;
  }

  async releaseInboundDedup(key: string): Promise<void> {
    await this.db.prepare(`DELETE FROM inbound_dedup WHERE dedup_key = ?`).bind(key).run();
  }

  async recordDispatch(record: DispatchRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR REPLACE INTO dispatch_records (idempotency_key, status, http_status, at_ms) VALUES (?,?,?,?)`
      )
      .bind(record.idempotencyKey, record.status, record.httpStatus ?? null, record.atMs)
      .run();
  }

  async getDispatch(key: string): Promise<DispatchRecord | undefined> {
    const row = await this.db.prepare(`SELECT * FROM dispatch_records WHERE idempotency_key = ?`).bind(key).first();
    if (!row) return undefined;
    const rec = row as Record<string, unknown>;
    return {
      idempotencyKey: String(rec.idempotency_key),
      status: rec.status as DispatchRecord["status"],
      httpStatus: rec.http_status != null ? Number(rec.http_status) : undefined,
      atMs: Number(rec.at_ms),
    };
  }

  private async isReplyCompleted(capabilityToken: string): Promise<boolean> {
    const row = await this.db
      .prepare(`SELECT reply_completed FROM capabilities WHERE capability_token = ?`)
      .bind(capabilityToken)
      .first<{ reply_completed?: number }>();
    return Boolean(row?.reply_completed);
  }

  async tryClaimOutbound(record: OutboundSendRecord): Promise<OutboundClaim> {
    if (await this.isReplyCompleted(record.capabilityToken)) return "capability_consumed";
    const prior = await this.getOutbound(record.idempotencyKey);
    if (prior) {
      if (prior.status === "pending") {
        if (record.atMs - prior.atMs < 60_000) return "in_flight";
        return "unknown_outcome";
      }
      if (prior.status === "unknown") return "unknown_outcome";
      if (prior.status === "failed") {
        await this.db
          .prepare(`UPDATE outbound_records SET status = 'pending', at_ms = ? WHERE idempotency_key = ?`)
          .bind(record.atMs, record.idempotencyKey)
          .run();
        return "claimed";
      }
      return "duplicate";
    }
    const res = await this.db
      .prepare(
        `INSERT OR IGNORE INTO outbound_records (idempotency_key, capability_token, status, at_ms) VALUES (?,?,?,?)`
      )
      .bind(record.idempotencyKey, record.capabilityToken, "pending", record.atMs)
      .run();
    if ((res.meta.changes ?? 0) !== 1) {
      const again = await this.getOutbound(record.idempotencyKey);
      if (again?.status === "pending") return "in_flight";
      return "duplicate";
    }
    return "claimed";
  }

  async recordOutbound(record: OutboundSendRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR REPLACE INTO outbound_records (idempotency_key, capability_token, status, at_ms) VALUES (?,?,?,?)`
      )
      .bind(record.idempotencyKey, record.capabilityToken, record.status, record.atMs)
      .run();
  }

  async getOutbound(key: string): Promise<OutboundSendRecord | undefined> {
    const row = await this.db.prepare(`SELECT * FROM outbound_records WHERE idempotency_key = ?`).bind(key).first();
    if (!row) return undefined;
    const rec = row as Record<string, unknown>;
    return {
      idempotencyKey: String(rec.idempotency_key),
      capabilityToken: String(rec.capability_token),
      status: rec.status as OutboundSendRecord["status"],
      atMs: Number(rec.at_ms),
    };
  }

  async upsertKnownDirectTarget(target: KnownDirectTarget): Promise<void> {
    const displayName = target.displayName?.trim() || null;
    await this.db
      .prepare(
        `INSERT INTO known_direct_targets (
          binding_id, kind, receive_id, receive_id_type, display_name, chat_id, updated_at_ms
        ) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(binding_id, kind, receive_id) DO UPDATE SET
          receive_id_type = excluded.receive_id_type,
          chat_id = COALESCE(excluded.chat_id, known_direct_targets.chat_id),
          display_name = CASE
            WHEN excluded.display_name IS NOT NULL AND excluded.display_name != '' THEN excluded.display_name
            ELSE known_direct_targets.display_name
          END,
          updated_at_ms = excluded.updated_at_ms`
      )
      .bind(
        target.bindingId,
        target.kind,
        target.receiveId,
        target.receiveIdType,
        displayName,
        target.chatId ?? null,
        target.updatedAtMs
      )
      .run();
  }

  async listKnownDirectTargets(bindingId: string): Promise<KnownDirectTarget[]> {
    const { results } = await this.db
      .prepare(`SELECT * FROM known_direct_targets WHERE binding_id = ?`)
      .bind(bindingId)
      .all<Record<string, unknown>>();
    return (results ?? []).map((row) => ({
      bindingId: String(row.binding_id),
      kind: row.kind === "p2p" ? "p2p" : "group",
      receiveId: String(row.receive_id),
      receiveIdType: row.receive_id_type === "open_id" ? "open_id" : "chat_id",
      displayName: row.display_name ? String(row.display_name) : undefined,
      chatId: row.chat_id ? String(row.chat_id) : undefined,
      updatedAtMs: Number(row.updated_at_ms),
    }));
  }

  async hasOpenInboundCapability(bindingId: string, nowMs: number): Promise<boolean> {
    return (await this.listOpenInboundConversations(bindingId, nowMs)).length > 0;
  }

  async listOpenInboundConversations(bindingId: string, nowMs: number): Promise<OpenInboundConversation[]> {
    const result = await this.db
      .prepare(
        `SELECT chat_id, chat_kind, sender_open_id FROM capabilities
         WHERE binding_id = ? AND reply_completed = 0 AND expires_at_ms > ?`
      )
      .bind(bindingId, nowMs)
      .all();
    const rows = (result.results ?? []) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      chatId: String(row.chat_id),
      chatKind: row.chat_kind === "p2p" ? "p2p" : "group",
      senderOpenId: String(row.sender_open_id),
    }));
  }

  async tryClaimDirectOutbound(record: DirectOutboundRecord): Promise<DirectOutboundClaim> {
    const prior = await this.getDirectOutbound(record.idempotencyKey);
    if (prior) {
      if (prior.status === "pending") {
        if (record.atMs - prior.atMs < 60_000) return "in_flight";
        return "unknown_outcome";
      }
      if (prior.status === "unknown") return "unknown_outcome";
      if (prior.status === "failed") {
        await this.db
          .prepare(`UPDATE direct_outbound_records SET status = 'pending', at_ms = ? WHERE idempotency_key = ?`)
          .bind(record.atMs, record.idempotencyKey)
          .run();
        return "claimed";
      }
      return "duplicate";
    }
    const res = await this.db
      .prepare(
        `INSERT OR IGNORE INTO direct_outbound_records (idempotency_key, binding_id, status, at_ms) VALUES (?,?,?,?)`
      )
      .bind(record.idempotencyKey, record.bindingId, "pending", record.atMs)
      .run();
    if ((res.meta.changes ?? 0) !== 1) {
      const again = await this.getDirectOutbound(record.idempotencyKey);
      if (again?.status === "pending") return "in_flight";
      return "duplicate";
    }
    return "claimed";
  }

  async recordDirectOutbound(record: DirectOutboundRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR REPLACE INTO direct_outbound_records (idempotency_key, binding_id, status, at_ms) VALUES (?,?,?,?)`
      )
      .bind(record.idempotencyKey, record.bindingId, record.status, record.atMs)
      .run();
  }

  async getDirectOutbound(key: string): Promise<DirectOutboundRecord | undefined> {
    const row = await this.db
      .prepare(`SELECT * FROM direct_outbound_records WHERE idempotency_key = ?`)
      .bind(key)
      .first();
    if (!row) return undefined;
    const rec = row as Record<string, unknown>;
    return {
      idempotencyKey: String(rec.idempotency_key),
      bindingId: String(rec.binding_id),
      status: rec.status as DirectOutboundRecord["status"],
      atMs: Number(rec.at_ms),
    };
  }

  async reserveDirectHourly(bindingId: string, nowMs: number, limit: number): Promise<boolean> {
    const hour = directHourBucket(nowMs);
    await this.db
      .prepare(
        `INSERT INTO direct_send_hours (binding_id, hour_bucket, send_count) VALUES (?,?,0)
         ON CONFLICT(binding_id, hour_bucket) DO NOTHING`
      )
      .bind(bindingId, hour)
      .run();
    const res = await this.db
      .prepare(
        `UPDATE direct_send_hours SET send_count = send_count + 1
         WHERE binding_id = ? AND hour_bucket = ? AND send_count < ?`
      )
      .bind(bindingId, hour, limit)
      .run();
    return (res.meta.changes ?? 0) === 1;
  }

  async releaseDirectHourly(bindingId: string, nowMs: number): Promise<void> {
    const hour = directHourBucket(nowMs);
    await this.db
      .prepare(
        `UPDATE direct_send_hours SET send_count = send_count - 1
         WHERE binding_id = ? AND hour_bucket = ? AND send_count > 0`
      )
      .bind(bindingId, hour)
      .run();
  }

  async countDirectBeats(bindingId: string, receiveKey: string, sinceMs: number, nowMs: number): Promise<number> {
    await this.db
      .prepare(`DELETE FROM direct_send_beats WHERE at_ms < ?`)
      .bind(nowMs - 2_000)
      .run();
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM direct_send_beats
         WHERE binding_id = ? AND receive_key = ? AND at_ms >= ? AND at_ms <= ?`
      )
      .bind(bindingId, receiveKey, sinceMs, nowMs)
      .first<{ c: number }>();
    return Number(row?.c ?? 0);
  }

  async addDirectBeat(bindingId: string, receiveKey: string, atMs: number): Promise<void> {
    await this.db
      .prepare(`INSERT INTO direct_send_beats (binding_id, receive_key, at_ms) VALUES (?,?,?)`)
      .bind(bindingId, receiveKey, atMs)
      .run();
  }
}
