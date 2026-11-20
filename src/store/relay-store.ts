import type { DispatchRecord, OutboundSendRecord, RelayContext } from "../types.js";

export type OutboundClaim =
  | "claimed"
  | "duplicate"
  | "in_flight"
  | "capability_consumed";

export interface RelayStore {
  close(): void;

  putContext(ctx: RelayContext): void;
  getContext(token: string, nowMs: number): RelayContext | undefined;
  deleteContext(token: string): void;
  markReplyCompleted(capabilityToken: string, nowMs: number): boolean;

  appendTurn(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId: string | undefined,
    turn: { role: "user" | "assistant"; text: string }
  ): void;
  getTurns(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId?: string
  ): string[];
  popLastTurn(
    bindingId: string,
    chatId: string,
    senderOpenId: string,
    rootId: string | undefined,
    role: "user" | "assistant"
  ): void;

  releaseInboundDedup(key: string): void;
  markInboundOnce(key: string, ttlMs: number, nowMs: number): boolean;

  recordDispatch(record: DispatchRecord): void;
  getDispatch(key: string): DispatchRecord | undefined;

  tryClaimOutbound(record: OutboundSendRecord): OutboundClaim;
  recordOutbound(record: OutboundSendRecord): void;
  getOutbound(key: string): OutboundSendRecord | undefined;
}