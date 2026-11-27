import type { KnownDirectTarget, OpenInboundConversation } from "../relay/direct-target";
import { NOTICE_CLAIM_MS, SILENCE_NOTICE_MS } from "../relay/status-notice";
import type { DispatchRecord, OutboundSendRecord, RelayContext } from "../types";

export type OutboundClaim = "claimed" | "duplicate" | "in_flight" | "capability_consumed" | "unknown_outcome";

export type StatusNoticeKind = "timeout" | "wake";

export type DirectOutboundClaim = "claimed" | "duplicate" | "in_flight" | "unknown_outcome";

export type DirectOutboundRecord = {
  idempotencyKey: string;
  bindingId: string;
  status: "pending" | "sent" | "duplicate" | "dry_run" | "failed" | "unknown";
  atMs: number;
};

export interface RelayStore {
  putContext(ctx: RelayContext): Promise<void>;
  setReaction(
    capabilityToken: string,
    state: NonNullable<RelayContext["reactionState"]>,
    details?: { reactionId?: string; messageId?: string; error?: string }
  ): Promise<void>;
  getContext(token: string, nowMs: number): Promise<RelayContext | undefined>;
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
}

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
