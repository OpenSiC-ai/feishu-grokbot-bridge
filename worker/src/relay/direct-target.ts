import type { ChatKind } from "../types";

export type DirectAllowTarget = {
  alias: string;
  kind: ChatKind;
  receiveIdType: "open_id" | "chat_id";
  receiveId: string;
  /** Present for groups. Optional for p2p allowlist entries that have never inbound. */
  chatId?: string;
};

/**
 * The shared Worker secret RELAY_MCP_HTTP_BEARER authenticates only as this binding.
 * It is not a direct-send default and does not mean "whichever bot is loaded".
 */
export const PILOT_DIRECT_BINDING_ID = "pilot-jiang-sicheng";

export const DIRECT_SEND_HOURLY_LIMIT = 10;
export const DIRECT_SEND_USER_QPS = 5;
export const DIRECT_SEND_QPS_WINDOW_MS = 1_000;

export const FORBIDDEN_DIRECT_RECIPIENT_KEYS = [
  "chat_id",
  "open_id",
  "bot_id",
  "message_id",
  "union_id",
  "user_id",
  "receive_id",
  "receive_id_type",
] as const;

/** Caller-supplied identity. Direct send takes the binding from the MCP bearer, never from these fields. */
export const FORBIDDEN_DIRECT_CALLER_KEYS = ["binding_id", "binding", "grok_bot_id", "bot"] as const;

const RAW_ID_RE = /^(ou_|oc_|om_|on_|cli_|ud_)[A-Za-z0-9_-]{3,}$/i;
export const OPEN_ID_RE = /^ou_[A-Za-z0-9]{4,64}$/;
export const CHAT_ID_RE = /^oc_[A-Za-z0-9]{4,64}$/;

export type KnownDirectTarget = {
  bindingId: string;
  kind: ChatKind;
  receiveId: string;
  receiveIdType: "open_id" | "chat_id";
  displayName?: string;
  chatId?: string;
  updatedAtMs: number;
};

export type ResolvedDirectTarget = {
  kind: ChatKind;
  receiveIdType: "open_id" | "chat_id";
  receiveId: string;
  chatId?: string;
};

export type OpenInboundConversation = {
  chatId: string;
  chatKind: ChatKind;
  senderOpenId: string;
};

/** 唯一命中是否就是某条未完成入站 capability 的当前对话：同一 chat_id，或同一 p2p 对手。 */
export function targetMatchesOpenInbound(
  target: ResolvedDirectTarget,
  open: OpenInboundConversation[]
): boolean {
  return open.some((ctx) => {
    if (target.chatId && target.chatId === ctx.chatId) return true;
    if (target.receiveIdType === "chat_id" && target.receiveId === ctx.chatId) return true;
    return (
      ctx.chatKind === "p2p" &&
      target.kind === "p2p" &&
      target.receiveIdType === "open_id" &&
      target.receiveId === ctx.senderOpenId
    );
  });
}

export type ResolveDirectTargetResult =
  | { ok: true; target: ResolvedDirectTarget }
  | { ok: false; error: "target_required" | "target_not_found" | "target_ambiguous" | "target_invalid" };

export function normalizeTargetName(value: string): string {
  return value.normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US");
}

export function looksLikeRecipientId(value: string): boolean {
  return RAW_ID_RE.test(value.normalize("NFC").trim());
}

export function forbiddenRecipientFields(args: Record<string, unknown> | undefined): string[] {
  if (!args) return [];
  return FORBIDDEN_DIRECT_RECIPIENT_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(args, key));
}

export function forbiddenDirectCallerFields(args: Record<string, unknown> | undefined): string[] {
  if (!args) return [];
  return [...forbiddenRecipientFields(args), ...FORBIDDEN_DIRECT_CALLER_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(args, key))];
}

export function targetIdentity(target: { receiveIdType: string; receiveId: string }): string {
  return `${target.receiveIdType}:${target.receiveId}`;
}

function namedEntries(
  known: KnownDirectTarget[],
  allowlist: DirectAllowTarget[]
): Array<ResolvedDirectTarget & { name: string }> {
  const entries: Array<ResolvedDirectTarget & { name: string }> = [];
  for (const item of known) {
    const name = item.displayName ? normalizeTargetName(item.displayName) : "";
    if (!name || looksLikeRecipientId(item.displayName ?? "")) continue;
    entries.push({
      name,
      kind: item.kind,
      receiveIdType: item.receiveIdType,
      receiveId: item.receiveId,
      chatId: item.chatId,
    });
  }
  for (const item of allowlist) {
    const name = normalizeTargetName(item.alias);
    if (!name || looksLikeRecipientId(item.alias)) continue;
    entries.push({
      name,
      kind: item.kind,
      receiveIdType: item.receiveIdType,
      receiveId: item.receiveId,
      chatId: item.chatId,
    });
  }
  return entries;
}

function uniqueTargets(items: ResolvedDirectTarget[]): ResolvedDirectTarget[] {
  const map = new Map<string, ResolvedDirectTarget>();
  for (const item of items) map.set(targetIdentity(item), item);
  return [...map.values()];
}

export function collectSendableTargets(
  known: KnownDirectTarget[],
  allowlist: DirectAllowTarget[]
): ResolvedDirectTarget[] {
  const items: ResolvedDirectTarget[] = [
    ...known.map((item) => ({
      kind: item.kind,
      receiveIdType: item.receiveIdType,
      receiveId: item.receiveId,
      chatId: item.chatId,
    })),
    ...allowlist.map((item) => ({
      kind: item.kind,
      receiveIdType: item.receiveIdType,
      receiveId: item.receiveId,
      chatId: item.chatId,
    })),
  ].filter((item) => (item.receiveIdType === "open_id" ? OPEN_ID_RE.test(item.receiveId) : CHAT_ID_RE.test(item.receiveId)));
  return uniqueTargets(items);
}

export function resolveDirectTarget(args: {
  target?: string;
  known: KnownDirectTarget[];
  allowlist: DirectAllowTarget[];
}): ResolveDirectTargetResult {
  const sendable = collectSendableTargets(args.known, args.allowlist);
  if (args.target === undefined) {
    if (sendable.length === 1) return { ok: true, target: sendable[0]! };
    return { ok: false, error: "target_required" };
  }
  if (typeof args.target !== "string") return { ok: false, error: "target_invalid" };
  const trimmed = args.target.normalize("NFC").trim();
  if (!trimmed) return { ok: false, error: "target_invalid" };
  if (looksLikeRecipientId(trimmed)) return { ok: false, error: "target_invalid" };
  const wanted = normalizeTargetName(trimmed);
  if (!wanted) return { ok: false, error: "target_invalid" };
  const matches = uniqueTargets(namedEntries(args.known, args.allowlist).filter((item) => item.name === wanted));
  if (matches.length === 1) return { ok: true, target: matches[0]! };
  if (matches.length > 1) return { ok: false, error: "target_ambiguous" };
  return { ok: false, error: "target_not_found" };
}
