import type { BindingConfig } from "../config";
import { liveWindowOpen, type LiveUntilMs } from "../lib/live-window";
import { feishuOrigin, fetchTenantToken, fetchWithTimeout } from "./tenant";

/**
 * Receipt emoji: light-blue speech bubble with three dots.
 * https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message-reaction/emojis-introduce
 */
export const RECEIPT_EMOJI_TYPE = "Status_PrivateMessage";

const MESSAGE_ID_RE = /^om_[A-Za-z0-9]{8,128}$/;
const REACTION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;

export type ReactionCallDeps = {
  egressLive: boolean;
  fetchImpl?: typeof fetch;
  tokenTimeoutMs?: number;
  timeoutMs?: number;
  liveUntilMs?: LiveUntilMs;
  nowMs?: () => number;
  /** Cleanup of the receipt emoji may run after the reply window has closed. */
  ignoreClosedWindow?: boolean;
};

export type ReactionCallResult = {
  ok: boolean;
  reactionId?: string;
  error?: string;
  feishuCode?: number;
  outcome?: "unknown";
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
  const called = await callReaction(binding, messageId, deps, { method: "POST" });
  if (!called.ok || !called.payload) return called.result;
  const reactionId = called.payload.data?.reaction_id;
  if (typeof reactionId !== "string" || !REACTION_ID_RE.test(reactionId)) {
    return { ok: false, error: "reaction_id_missing", outcome: "unknown", feishuCode: called.result.feishuCode };
  }
  return { ok: true, reactionId };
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
  if (!REACTION_ID_RE.test(reactionId)) return { ok: false, error: "reaction_id_missing" };
  const called = await callReaction(binding, messageId, deps, { method: "DELETE", reactionId });
  if (!called.ok) return called.result;
  return { ok: true, reactionId };
}

async function callReaction(
  binding: BindingConfig,
  messageId: string,
  deps: ReactionCallDeps,
  call: { method: "POST" | "DELETE"; reactionId?: string }
): Promise<{ ok: true; payload?: FeishuReactionPayload; result: ReactionCallResult } | { ok: false; result: ReactionCallResult }> {
  if (!deps.egressLive) return { ok: false, result: { ok: false, error: "feishu_egress_disabled" } };
  const windowOpen = deps.ignoreClosedWindow || liveWindowOpen(deps.liveUntilMs ?? null, deps.nowMs?.() ?? Date.now());
  if (!windowOpen) {
    return { ok: false, result: { ok: false, error: "live_window_closed" } };
  }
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
  if (!deps.ignoreClosedWindow && !liveWindowOpen(deps.liveUntilMs ?? null, deps.nowMs?.() ?? Date.now())) {
    return { ok: false, result: { ok: false, error: "live_window_closed" } };
  }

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
        body: call.method === "POST" ? JSON.stringify({ reaction_type: { emoji_type: RECEIPT_EMOJI_TYPE } }) : undefined,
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
  let payload: FeishuReactionPayload;
  try {
    payload = (await response.json()) as FeishuReactionPayload;
  } catch {
    return { ok: false, result: { ok: false, error: "reaction_unknown", outcome: "unknown" } };
  }
  const feishuCode = typeof payload.code === "number" ? payload.code : undefined;
  if (payload.code !== 0) {
    return { ok: false, result: { ok: false, error: reactionError(feishuCode), feishuCode } };
  }
  return { ok: true, payload, result: { ok: true, feishuCode } };
}

type FeishuReactionPayload = {
  code?: unknown;
  data?: { reaction_id?: unknown };
};

export function reactionError(code: number | undefined): string {
  if (code === 99991663 || code === 99991672) return "permission_denied";
  if (typeof code === "number" && Number.isInteger(code) && code >= 0 && code < 1_000_000_000) return `feishu_${code}`;
  return "feishu_api_error";
}
