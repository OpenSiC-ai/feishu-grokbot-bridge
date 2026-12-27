import type { KnownDirectTarget, OpenInboundConversation } from "../relay/direct-target";
import { NOTICE_CLAIM_MS, SILENCE_NOTICE_MS } from "../relay/status-notice";
import type { DispatchRecord, OutboundSendRecord, RelayContext, StoredInboundImage } from "../types";

export type OutboundClaim = "claimed" | "duplicate" | "in_flight" | "capability_consumed" | "unknown_outcome";

export type StatusNoticeKind = "timeout" | "wake";

export type DirectOutboundClaim = "claimed" | "duplicate" | "in_flight" | "unknown_outcome";

export type DirectOutboundRecord = {
  idempotencyKey: string;
  bindingId: string;
  status: "pending" | "sent" | "duplicate" | "dry_run" | "failed" | "unknown";
  atMs: number;
};

/** One binding's owner verification code. `code` is relay-generated. Do not log it. */
export type BindingOwnerChallenge = {
  bindingId: string;
  code: string;
  expiresAtMs: number;
  attempts: number;
  createdAtMs: number;
  state: "open" | "consumed" | "locked";
};

/** The owner tables are not on this database yet. Callers must not treat that as success. */
export class OwnerStoreError extends Error {
  readonly code = "owner_store_unavailable" as const;
  constructor() {
    super("owner_store_unavailable");
    this.name = "OwnerStoreError";
  }
}

export interface RelayStore {
  putContext(ctx: RelayContext): Promise<void>;
  setReaction(
    capabilityToken: string,
    state: NonNullable<RelayContext["reactionState"]>,
    details?: { reactionId?: string; messageId?: string; error?: string }
  ): Promise<void>;
  getContext(token: string, nowMs: number): Promise<RelayContext | undefined>;
  /** Replace image refs for this wake. Missing column is treated as a store failure by D1. */
  setInboundImages(capabilityToken: string, images: StoredInboundImage[]): Promise<void>;
  /** Includes expired rows. Does not delete. */
  getContextAny(token: string): Promise<RelayContext | undefined>;
  getContextByCorrelation(correlationId: string, nowMs: number): Promise<RelayContext | undefined>;
  deleteContext(token: string): Promise<void>;
  markReplyCompleted(capabilityToken: string, nowMs: number): Promise<boolean>;
  /** Close this wake as intentional silence. Fails when it is expired, already answered, or already silent. */
  claimSilence(capabilityToken: string, nowMs: number): Promise<boolean>;
  listDueTimeoutTokens(nowMs: number, limit: number): Promise<string[]>;
  /**
   * Own one status quote-reply. Timeout claims are only due after SILENCE_NOTICE_MS.
   * A second caller gets undefined until a crashed claim is older than NOTICE_CLAIM_MS.
   */
  claimNotice(capabilityToken: string, kind: StatusNoticeKind, nowMs: number): Promise<RelayContext | undefined>;
  settleNotice(capabilityToken: string, notice: "none" | StatusNoticeKind): Promise<void>;

  conversationKey(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId?: string
  ): string;
  appendTurn(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId: string | undefined,
    turn: { role: "user" | "assistant"; text: string }
  ): Promise<void>;
  getTurns(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId?: string
  ): Promise<string[]>;
  popLastTurn(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId: string | undefined,
    role: "user" | "assistant"
  ): Promise<void>;

  markInboundOnce(key: string, ttlMs: number, nowMs: number): Promise<boolean>;
  releaseInboundDedup(key: string): Promise<void>;

  recordDispatch(record: DispatchRecord): Promise<void>;
  getDispatch(key: string): Promise<DispatchRecord | undefined>;

  tryClaimOutbound(record: OutboundSendRecord): Promise<OutboundClaim>;
  recordOutbound(record: OutboundSendRecord): Promise<void>;
  getOutbound(key: string): Promise<OutboundSendRecord | undefined>;

  upsertKnownDirectTarget(target: KnownDirectTarget): Promise<void>;
  listKnownDirectTargets(bindingId: string): Promise<KnownDirectTarget[]>;
  hasOpenInboundCapability(bindingId: string, nowMs: number): Promise<boolean>;
  listOpenInboundConversations(bindingId: string, nowMs: number): Promise<OpenInboundConversation[]>;

  tryClaimDirectOutbound(record: DirectOutboundRecord): Promise<DirectOutboundClaim>;
  recordDirectOutbound(record: DirectOutboundRecord): Promise<void>;
  getDirectOutbound(key: string): Promise<DirectOutboundRecord | undefined>;

  reserveDirectHourly(bindingId: string, nowMs: number, limit: number): Promise<boolean>;
  releaseDirectHourly(bindingId: string, nowMs: number): Promise<void>;
  countDirectBeats(bindingId: string, receiveKey: string, sinceMs: number, nowMs: number): Promise<number>;
  addDirectBeat(bindingId: string, receiveKey: string, atMs: number): Promise<void>;

  /**
   * Owner open_id for this binding, including a PILOT_* binding that has no settings row.
   * Missing table means no owner yet. Does not throw OwnerStoreError.
   */
  getBindingOwner(bindingId: string): Promise<string | undefined>;
  /** Insert or replace the owner. Throws OwnerStoreError when the table is missing. */
  setBindingOwner(bindingId: string, ownerOpenId: string, nowMs: number): Promise<void>;
  /** Missing table means no challenge. Does not throw OwnerStoreError. */
  getOwnerChallenge(bindingId: string): Promise<BindingOwnerChallenge | undefined>;
  /** Replace the one challenge for this binding. Throws OwnerStoreError when the table is missing. */
  putOwnerChallenge(challenge: BindingOwnerChallenge): Promise<void>;
  /**
   * Open, unexpired, and equal to `code` becomes consumed.
   * Returns false when the row was no longer usable. Throws OwnerStoreError when the table is missing.
   */
  consumeOwnerChallenge(bindingId: string, code: string, nowMs: number): Promise<boolean>;
  /**
   * Count one wrong attempt against the open unexpired code.
   * The attempt that reaches the limit locks the code.
   */
  recordOwnerCodeFailure(bindingId: string, nowMs: number, maxAttempts: number): Promise<"wrong" | "locked" | "closed">;

  /** False when migration 0012 is not on this database yet. Callers skip the patrol. */
  tasklistPatrolReady(): Promise<boolean>;
  listTaskPatrolSnapshots(bindingId: string): Promise<TaskPatrolSnapshot[]>;
  getTaskPatrolSnapshot(bindingId: string, taskGuid: string): Promise<TaskPatrolSnapshot | undefined>;
  upsertTaskPatrolSnapshot(row: TaskPatrolSnapshot): Promise<void>;
}

export type TaskPatrolPresence = "listed" | "completed" | "removed" | "marker";

/** Last patrol view of one task, or a list-seen marker. Does not store open_id. */
export type TaskPatrolSnapshot = {
  bindingId: string;
  taskGuid: string;
  tasklistGuid: string;
  tasklistName: string;
  summary: string;
  description: string;
  updatedAt: string;
  completedAt: string;
  dueTimestamp: string;
  latestCommentId: string;
  attachmentCount: number;
  fingerprint: string;
  lastNotifiedAt?: number;
  seenAtMs: number;
  presence: TaskPatrolPresence;
};

type NoticeRow = Pick<
  RelayContext,
  "replyCompleted" | "turnOutcome" | "reactionState" | "statusNotice" | "noticeClaimMs" | "createdAtMs"
>;

/** The bot was woken. Egress-off turns stay at reaction state none and get no sentence. */
export function timeoutNoticeDue(ctx: NoticeRow, nowMs: number): boolean {
  if (ctx.replyCompleted) return false;
  if ((ctx.turnOutcome ?? "open") !== "open") return false;
  if ((ctx.reactionState ?? "none") === "none") return false;
  const notice = ctx.statusNotice ?? "none";
  if (notice === "timeout" || notice === "wake") return false;
  if (ctx.createdAtMs + SILENCE_NOTICE_MS > nowMs) return false;
  if (notice === "claiming") return (ctx.noticeClaimMs ?? 0) <= nowMs - NOTICE_CLAIM_MS;
  return notice === "none";
}

/** Keep an expired row only long enough to quote the timeout sentence and drop the thinking emoji. */
export function shouldKeepExpiredForNotice(ctx: NoticeRow, nowMs: number): boolean {
  if ((ctx.statusNotice ?? "none") === "claiming") return true;
  return timeoutNoticeDue(ctx, nowMs);
}
