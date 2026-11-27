import type { BindingConfig } from "../config";
import type { LiveUntilMs } from "../lib/live-window";
import { feishuOrigin, fetchTenantToken, fetchWithTimeout } from "./tenant";

/**
 * Receipt emoji: light-blue speech bubble with three dots.
 * https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message-reaction/emojis-introduce
 */
export const RECEIPT_EMOJI_TYPE = "Status_PrivateMessage";

const MESSAGE_ID_RE = /^om_[A-Za-z0-9]{8,128}$/;
const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;
/** Safety cap only. Official ids are not limited to 128 characters or [A-Za-z0-9_-]. */
const REACTION_ID_MAX_LENGTH = 2048;

export type ReactionCallDeps = {
  egressLive: boolean;
  fetchImpl?: typeof fetch;
  tokenTimeoutMs?: number;
  timeoutMs?: number;
  /** Ignored. Time-window gating has been removed. */
  liveUntilMs?: LiveUntilMs;
  nowMs?: () => number;
  /** Cleanup of the receipt emoji may run after the reply window has closed. */
  /** Ignored. Kept for call-site compatibility; the window no longer closes. */
  ignoreClosedWindow?: boolean;
};

export type ReactionIdDiagnostic = {
  id_length: number;
  id_type: string;
  has_non_safe_charset: boolean;
  data_keys: string[];
};

export type ReactionCallResult = {
  ok: boolean;
  reactionId?: string;
  error?: string;
  feishuCode?: number;
  outcome?: "unknown";
  diagnostic?: ReactionIdDiagnostic;
};

/**
 * Add the receipt emoji on the user's message.
 * POST /open-apis/im/v1/messages/:message_id/reactions
 * https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create
 */
export async function addThinkingReaction(
  binding: BindingConfig,
  messageId: string,
  deps: ReactionCallDeps
): Promise<ReactionCallResult> {
  return addEmojiReaction(binding, messageId, RECEIPT_EMOJI_TYPE, deps);
}

async function addEmojiReaction(
  binding: BindingConfig,
  messageId: string,
  emojiType: string,
  deps: ReactionCallDeps
): Promise<ReactionCallResult> {
  const called = await callReaction(binding, messageId, deps, { method: "POST", emojiType });
  if (!called.ok || called.payload === undefined) return called.result;
  const read = readReactionId(called.payload);
  if (!read.reactionId) {
    return {
      ok: false,
      error: "reaction_id_missing",
      outcome: "unknown",
      feishuCode: called.result.feishuCode,
      diagnostic: read.diagnostic,
    };
  }
  return { ok: true, reactionId: read.reactionId };
}

/**
 * Remove a reaction this app created.
 * DELETE /open-apis/im/v1/messages/:message_id/reactions/:reaction_id
 * https://open.feishu.cn/document/server-docs/im-v1/message-reaction/delete
 */
export async function deleteMessageReaction(
  binding: BindingConfig,
  messageId: string,
  reactionId: string,
  deps: ReactionCallDeps
): Promise<ReactionCallResult> {
  if (!isUsableReactionId(reactionId)) return { ok: false, error: "reaction_id_missing" };
  const called = await callReaction(binding, messageId, deps, { method: "DELETE", reactionId });
  if (!called.ok) return called.result;
  return { ok: true, reactionId };
}

async function callReaction(
  binding: BindingConfig,
  messageId: string,
  deps: ReactionCallDeps,
  call: { method: "POST" | "DELETE"; reactionId?: string; emojiType?: string }
): Promise<{ ok: true; payload?: unknown; result: ReactionCallResult } | { ok: false; result: ReactionCallResult }> {
  if (!deps.egressLive) return { ok: false, result: { ok: false, error: "feishu_egress_disabled" } };
  const origin = feishuOrigin(binding.feishuDomain);
  const secret = binding.feishuAppSecret?.trim() ?? "";
  if (!origin || !APP_ID_RE.test(binding.feishuAppId) || secret.length < 8) {
    return { ok: false, result: { ok: false, error: "feishu_egress_not_configured" } };
  }
  if (!MESSAGE_ID_RE.test(messageId)) {
    return { ok: false, result: { ok: false, error: "feishu_reply_target_invalid" } };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const token = await fetchTenantToken(fetchImpl, origin, binding.feishuAppId, secret, deps.tokenTimeoutMs ?? 4_000);
  if (!token.ok) return { ok: false, result: { ok: false, error: "feishu_token_failed" } };

  const suffix = call.reactionId ? `/${encodeURIComponent(call.reactionId)}` : "";
  const url = `${origin}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions${suffix}`;
  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: call.method,
        headers: {
          Authorization: `Bearer ${token.token}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body:
          call.method === "POST"
            ? JSON.stringify({ reaction_type: { emoji_type: call.emojiType ?? RECEIPT_EMOJI_TYPE } })
            : undefined,
      },
      deps.timeoutMs ?? 8_000
    );
  } catch {
    return { ok: false, result: { ok: false, error: "reaction_unknown", outcome: "unknown" } };
  }
  if (response.status === 429) return { ok: false, result: { ok: false, error: "feishu_rate_limited" } };
  if (response.status >= 500 || response.status === 408) {
    return { ok: false, result: { ok: false, error: "reaction_unknown", outcome: "unknown" } };
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, result: { ok: false, error: "reaction_unknown", outcome: "unknown" } };
  }
  const record = asRecord(payload);
  const feishuCode = typeof record?.code === "number" ? record.code : undefined;
  if (record?.code !== 0) {
    return { ok: false, result: { ok: false, error: reactionError(feishuCode), feishuCode } };
  }
  return { ok: true, payload, result: { ok: true, feishuCode } };
}

/**
 * Official create response puts the id at data.reaction_id.
 * https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create
 * Also accept the same id as a number, a JSON string data payload, camelCase, or one nested resource.
 * A non-empty id is kept even when it is longer than 128 or contains characters outside [A-Za-z0-9_-].
 */
export function readReactionId(payload: unknown): { reactionId?: string; diagnostic: ReactionIdDiagnostic } {
  const root = asRecord(payload);
  const data = unwrapData(root?.data);
  const dataKeys = data ? Object.keys(data).sort() : [];
  const candidates = [
    data?.reaction_id,
    data?.reactionId,
    asRecord(data?.reaction)?.reaction_id,
    asRecord(data?.reaction)?.reactionId,
    asRecord(data?.message_reaction)?.reaction_id,
    asRecord(data?.message_reaction)?.reactionId,
    asRecord(data?.item)?.reaction_id,
    firstRecord(data?.items)?.reaction_id,
    firstRecord(data?.reactions)?.reaction_id,
    root?.reaction_id,
    root?.reactionId,
  ];
  let seen: unknown = undefined;
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    if (seen === undefined) seen = candidate;
    const text = coerceReactionId(candidate);
    if (isUsableReactionId(text)) return { reactionId: text, diagnostic: describeReactionId(candidate, dataKeys) };
  }
  return { diagnostic: describeReactionId(seen, dataKeys) };
}

function describeReactionId(value: unknown, dataKeys: string[]): ReactionIdDiagnostic {
  const text = coerceReactionId(value);
  return {
    id_length: text.length,
    id_type: value === undefined || value === null ? "missing" : typeof value,
    has_non_safe_charset: /[^A-Za-z0-9_-]/.test(text),
    data_keys: dataKeys,
  };
}

function coerceReactionId(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "bigint") return String(value);
  return "";
}

function isUsableReactionId(value: string): boolean {
  if (!value || value.length > REACTION_ID_MAX_LENGTH) return false;
  if (/[\u0000-\u001F\u007F\s]/.test(value)) return false;
  if (/[\\/?#]/.test(value)) return false;
  return true;
}

function unwrapData(data: unknown): Record<string, unknown> | undefined {
  if (typeof data === "string") {
    const trimmed = data.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
    try {
      return unwrapData(JSON.parse(trimmed) as unknown);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(data)) return asRecord(data[0]);
  return asRecord(data);
}

function firstRecord(value: unknown): Record<string, unknown> | undefined {
  return Array.isArray(value) ? asRecord(value[0]) : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function reactionError(code: number | undefined): string {
  if (code === 99991663 || code === 99991672) return "permission_denied";
  if (typeof code === "number" && Number.isInteger(code) && code >= 0 && code < 1_000_000_000) return `feishu_${code}`;
  return "feishu_api_error";
}
