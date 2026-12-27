import { capabilityRouteFromStoredChat } from "../feishu/task-event";
import { directHourBucket } from "../lib/id";
import type { KnownDirectTarget, OpenInboundConversation } from "../relay/direct-target";
import { NOTICE_CLAIM_MS, SILENCE_NOTICE_MS } from "../relay/status-notice";
import { parseStoredInboundImages, serializeStoredInboundImages } from "../feishu/inbound-images";
import type { DispatchRecord, OutboundSendRecord, RelayContext, StoredInboundImage } from "../types";
import {
  OwnerStoreError,
  shouldKeepExpiredForNotice,
  type BindingOwnerChallenge,
  type DirectOutboundClaim,
  type DirectOutboundRecord,
  type OutboundClaim,
  type RelayStore,
  type StatusNoticeKind,
  type TaskPatrolPresence,
  type TaskPatrolSnapshot,
} from "./relay-store";

function rowToContext(row: Record<string, unknown>): RelayContext {
  const route = capabilityRouteFromStoredChat(row.chat_kind, row.chat_id, row.root_id);
  return {
    capabilityToken: String(row.capability_token),
    correlationId: row.correlation_id ? String(row.correlation_id) : undefined,
    bindingId: String(row.binding_id),
    feishuAppId: String(row.feishu_app_id),
    grokBotId: row.grok_bot_id ? String(row.grok_bot_id) : undefined,
    chatId: String(row.chat_id),
    chatKind: route.chatKind,
    relayKind: route.relayKind,
    taskGuid: route.taskGuid,
    taskUrl: route.taskUrl,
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
    turnOutcome: turnOutcome(row.turn_outcome),
    statusNotice: statusNotice(row.status_notice),
    noticeClaimMs: row.notice_claim_ms == null ? undefined : Number(row.notice_claim_ms),
    reactionId: row.reaction_id ? String(row.reaction_id) : undefined,
    reactionMessageId: row.reaction_message_id ? String(row.reaction_message_id) : undefined,
    reactionState: reactionState(row.reaction_state),
    reactionError: row.reaction_error ? String(row.reaction_error) : undefined,
    inboundImages: parseStoredInboundImages(row.inbound_images),
  };
}

function turnOutcome(value: unknown): RelayContext["turnOutcome"] {
  if (value === "silent" || value === "replied" || value === "open") return value;
  return "open";
}

function statusNotice(value: unknown): RelayContext["statusNotice"] {
  if (value === "none" || value === "claiming" || value === "timeout" || value === "wake") return value;
  return "none";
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
          mentioned_bot, created_at_ms, expires_at_ms, reply_completed, inbound_images
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .bind(
        ctx.capabilityToken,
        ctx.correlationId ?? null,
        ctx.bindingId,
        ctx.feishuAppId,
        ctx.grokBotId ?? null,
        ctx.chatId,
        storedChatKind(ctx),
        ctx.messageId,
        ctx.rootId ?? null,
        ctx.parentId ?? null,
        ctx.senderOpenId,
        ctx.tenantKey ?? null,
        ctx.userText,
        ctx.mentionedBot ? 1 : 0,
        ctx.createdAtMs,
        ctx.expiresAtMs,
        ctx.replyCompleted ? 1 : 0,
        serializeStoredInboundImages(ctx.inboundImages)
      )
      .run();
  }

  async setInboundImages(capabilityToken: string, images: StoredInboundImage[]): Promise<void> {
    await this.db
      .prepare(`UPDATE capabilities SET inbound_images = ? WHERE capability_token = ?`)
      .bind(serializeStoredInboundImages(images), capabilityToken)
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
      const expired = rowToContext(rec);
      if (!shouldKeepExpiredForNotice(expired, nowMs)) await this.deleteContext(token);
      return undefined;
    }
    return rowToContext(rec);
  }

  async getContextAny(token: string): Promise<RelayContext | undefined> {
    const row = await this.db.prepare(`SELECT * FROM capabilities WHERE capability_token = ?`).bind(token).first();
    if (!row) return undefined;
    return rowToContext(row as Record<string, unknown>);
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
        `UPDATE capabilities SET reply_completed = 1, turn_outcome = 'replied'
         WHERE capability_token = ? AND reply_completed = 0 AND expires_at_ms > ?`
      )
      .bind(capabilityToken, nowMs)
      .run();
    return (res.meta.changes ?? 0) === 1;
  }

  async claimSilence(capabilityToken: string, nowMs: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE capabilities SET turn_outcome = 'silent'
         WHERE capability_token = ? AND expires_at_ms > ? AND reply_completed = 0 AND turn_outcome = 'open'`
      )
      .bind(capabilityToken, nowMs)
      .run();
    return (res.meta.changes ?? 0) === 1;
  }

  async listDueTimeoutTokens(nowMs: number, limit: number): Promise<string[]> {
    const result = await this.db
      .prepare(
        `SELECT capability_token FROM capabilities
         WHERE reply_completed = 0
           AND turn_outcome = 'open'
           AND reaction_state != 'none'
           AND created_at_ms <= ?
           AND (
             status_notice = 'none'
             OR (status_notice = 'claiming' AND IFNULL(notice_claim_ms, 0) <= ?)
           )
         ORDER BY created_at_ms ASC
         LIMIT ?`
      )
      .bind(nowMs - SILENCE_NOTICE_MS, nowMs - NOTICE_CLAIM_MS, limit)
      .all<{ capability_token: string }>();
    return (result.results ?? []).map((row) => String(row.capability_token));
  }

  async claimNotice(
    capabilityToken: string,
    kind: StatusNoticeKind,
    nowMs: number
  ): Promise<RelayContext | undefined> {
    const due = kind === "timeout" ? "AND created_at_ms <= ?" : "";
    const res = await this.db
      .prepare(
        `UPDATE capabilities
         SET status_notice = 'claiming', notice_claim_ms = ?
         WHERE capability_token = ?
           AND reply_completed = 0
           AND turn_outcome = 'open'
           AND reaction_state != 'none'
           ${due}
           AND (
             status_notice = 'none'
             OR (status_notice = 'claiming' AND IFNULL(notice_claim_ms, 0) <= ?)
           )`
      )
      .bind(
        ...(kind === "timeout"
          ? [nowMs, capabilityToken, nowMs - SILENCE_NOTICE_MS, nowMs - NOTICE_CLAIM_MS]
          : [nowMs, capabilityToken, nowMs - NOTICE_CLAIM_MS])
      )
      .run();
    if ((res.meta.changes ?? 0) !== 1) return undefined;
    return this.getContextAny(capabilityToken);
  }

  async settleNotice(capabilityToken: string, notice: "none" | StatusNoticeKind): Promise<void> {
    await this.db
      .prepare(
        `UPDATE capabilities
         SET status_notice = ?, notice_claim_ms = CASE WHEN ? = 'none' THEN NULL ELSE notice_claim_ms END
         WHERE capability_token = ?`
      )
      .bind(notice, notice, capabilityToken)
      .run();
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
         WHERE binding_id = ? AND reply_completed = 0 AND turn_outcome = 'open' AND expires_at_ms > ?
           AND chat_kind IN ('p2p', 'group')`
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

  async getBindingOwner(bindingId: string): Promise<string | undefined> {
    try {
      const row = await this.db
        .prepare(`SELECT owner_open_id FROM binding_owner WHERE binding_id = ?`)
        .bind(bindingId)
        .first<{ owner_open_id?: string }>();
      const openId = row?.owner_open_id;
      return typeof openId === "string" && openId ? openId : undefined;
    } catch (error) {
      if (missingOwnerTable(error)) return undefined;
      throw error;
    }
  }

  async setBindingOwner(bindingId: string, ownerOpenId: string, nowMs: number): Promise<void> {
    try {
      await this.db
        .prepare(
          `INSERT INTO binding_owner (binding_id, owner_open_id, bound_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(binding_id) DO UPDATE SET
             owner_open_id = excluded.owner_open_id,
             updated_at_ms = excluded.updated_at_ms`
        )
        .bind(bindingId, ownerOpenId, nowMs, nowMs)
        .run();
    } catch (error) {
      if (missingOwnerTable(error)) throw new OwnerStoreError();
      throw error;
    }
  }

  async getOwnerChallenge(bindingId: string): Promise<BindingOwnerChallenge | undefined> {
    try {
      const row = await this.db
        .prepare(
          `SELECT binding_id, code, expires_at_ms, attempts, created_at_ms, state
           FROM binding_owner_challenge WHERE binding_id = ?`
        )
        .bind(bindingId)
        .first<Record<string, unknown>>();
      if (!row) return undefined;
      const state = row.state === "consumed" || row.state === "locked" || row.state === "open" ? row.state : undefined;
      if (!state || typeof row.code !== "string") return undefined;
      return {
        bindingId: String(row.binding_id),
        code: row.code,
        expiresAtMs: Number(row.expires_at_ms),
        attempts: Number(row.attempts),
        createdAtMs: Number(row.created_at_ms),
        state,
      };
    } catch (error) {
      if (missingOwnerTable(error)) return undefined;
      throw error;
    }
  }

  async putOwnerChallenge(challenge: BindingOwnerChallenge): Promise<void> {
    try {
      await this.db
        .prepare(
          `INSERT OR REPLACE INTO binding_owner_challenge (
            binding_id, code, expires_at_ms, attempts, created_at_ms, state
          ) VALUES (?,?,?,?,?,?)`
        )
        .bind(
          challenge.bindingId,
          challenge.code,
          challenge.expiresAtMs,
          challenge.attempts,
          challenge.createdAtMs,
          challenge.state
        )
        .run();
    } catch (error) {
      if (missingOwnerTable(error)) throw new OwnerStoreError();
      throw error;
    }
  }

  async consumeOwnerChallenge(bindingId: string, code: string, nowMs: number): Promise<boolean> {
    try {
      const res = await this.db
        .prepare(
          `UPDATE binding_owner_challenge
           SET state = 'consumed'
           WHERE binding_id = ? AND state = 'open' AND code = ? AND expires_at_ms > ?`
        )
        .bind(bindingId, code, nowMs)
        .run();
      return (res.meta.changes ?? 0) === 1;
    } catch (error) {
      if (missingOwnerTable(error)) throw new OwnerStoreError();
      throw error;
    }
  }

  async recordOwnerCodeFailure(
    bindingId: string,
    nowMs: number,
    maxAttempts: number
  ): Promise<"wrong" | "locked" | "closed"> {
    try {
      const res = await this.db
        .prepare(
          `UPDATE binding_owner_challenge
           SET attempts = attempts + 1,
               state = CASE WHEN attempts + 1 >= ? THEN 'locked' ELSE 'open' END
           WHERE binding_id = ? AND state = 'open' AND expires_at_ms > ?`
        )
        .bind(maxAttempts, bindingId, nowMs)
        .run();
      if ((res.meta.changes ?? 0) !== 1) return "closed";
      const row = await this.db
        .prepare(`SELECT state FROM binding_owner_challenge WHERE binding_id = ?`)
        .bind(bindingId)
        .first<{ state?: string }>();
      return row?.state === "locked" ? "locked" : "wrong";
    } catch (error) {
      if (missingOwnerTable(error)) throw new OwnerStoreError();
      throw error;
    }
  }

  async tasklistPatrolReady(): Promise<boolean> {
    try {
      await this.db.prepare(`SELECT 1 FROM tasklist_patrol_snapshot LIMIT 1`).first();
      return true;
    } catch (error) {
      if (missingTable(error)) return false;
      throw error;
    }
  }

  async listTaskPatrolSnapshots(bindingId: string): Promise<TaskPatrolSnapshot[]> {
    const result = await this.db
      .prepare(
        `SELECT binding_id, task_guid, tasklist_guid, tasklist_name, summary, description,
                updated_at, completed_at, due_timestamp, latest_comment_id, attachment_count,
                fingerprint, last_notified_at, seen_at_ms, presence
         FROM tasklist_patrol_snapshot WHERE binding_id = ? LIMIT 500`
      )
      .bind(bindingId)
      .all<Record<string, unknown>>();
    return (result.results ?? []).map(rowToPatrolSnapshot);
  }

  async getTaskPatrolSnapshot(bindingId: string, taskGuid: string): Promise<TaskPatrolSnapshot | undefined> {
    const row = await this.db
      .prepare(
        `SELECT binding_id, task_guid, tasklist_guid, tasklist_name, summary, description,
                updated_at, completed_at, due_timestamp, latest_comment_id, attachment_count,
                fingerprint, last_notified_at, seen_at_ms, presence
         FROM tasklist_patrol_snapshot WHERE binding_id = ? AND task_guid = ?`
      )
      .bind(bindingId, taskGuid)
      .first<Record<string, unknown>>();
    return row ? rowToPatrolSnapshot(row) : undefined;
  }

  async upsertTaskPatrolSnapshot(row: TaskPatrolSnapshot): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR REPLACE INTO tasklist_patrol_snapshot (
          binding_id, task_guid, tasklist_guid, tasklist_name, summary, description,
          updated_at, completed_at, due_timestamp, latest_comment_id, attachment_count,
          fingerprint, last_notified_at, seen_at_ms, presence
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .bind(
        row.bindingId,
        row.taskGuid,
        row.tasklistGuid,
        row.tasklistName,
        row.summary,
        row.description,
        row.updatedAt,
        row.completedAt,
        row.dueTimestamp,
        row.latestCommentId,
        row.attachmentCount,
        row.fingerprint,
        row.lastNotifiedAt ?? null,
        row.seenAtMs,
        row.presence
      )
      .run();
  }
}

function storedChatKind(ctx: RelayContext): string {
  if (ctx.relayKind === "task") return "task";
  if (ctx.relayKind === "tasklist") return "tasklist";
  return ctx.chatKind;
}

function rowToPatrolSnapshot(row: Record<string, unknown>): TaskPatrolSnapshot {
  const presence = patrolPresence(row.presence);
  return {
    bindingId: String(row.binding_id),
    taskGuid: String(row.task_guid),
    tasklistGuid: String(row.tasklist_guid),
    tasklistName: String(row.tasklist_name ?? ""),
    summary: String(row.summary ?? ""),
    description: String(row.description ?? ""),
    updatedAt: String(row.updated_at ?? ""),
    completedAt: String(row.completed_at ?? "0"),
    dueTimestamp: String(row.due_timestamp ?? ""),
    latestCommentId: String(row.latest_comment_id ?? ""),
    attachmentCount: Number(row.attachment_count ?? 0),
    fingerprint: String(row.fingerprint ?? ""),
    lastNotifiedAt: row.last_notified_at == null ? undefined : Number(row.last_notified_at),
    seenAtMs: Number(row.seen_at_ms),
    presence,
  };
}

function patrolPresence(value: unknown): TaskPatrolPresence {
  if (value === "listed" || value === "completed" || value === "removed" || value === "marker") return value;
  return "listed";
}

function missingTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes("no such table");
}

function missingOwnerTable(error: unknown): boolean {
  return missingTable(error);
}
