import type { KnownDirectTarget, OpenInboundConversation } from "../relay/direct-target";
import type { DispatchRecord, OutboundSendRecord, RelayContext } from "../types";

export type OutboundClaim = "claimed" | "duplicate" | "in_flight" | "capability_consumed" | "unknown_outcome";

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
  getContextByCorrelation(correlationId: string, nowMs: number): Promise<RelayContext | undefined>;
  deleteContext(token: string): Promise<void>;
  markReplyCompleted(capabilityToken: string, nowMs: number): Promise<boolean>;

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
