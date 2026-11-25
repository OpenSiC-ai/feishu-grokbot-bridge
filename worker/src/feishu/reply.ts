import type { BindingConfig } from "../config";
import { liveWindowOpen, type LiveUntilMs } from "../lib/live-window";
import type { RelayContext } from "../types";
import { feishuOrigin, fetchTenantToken, fetchWithTimeout } from "./tenant";

export type FeishuSendResult = {
  ok: boolean;
  dryRun: boolean;
  suppressed?: string;
  feishuMessageId?: string;
  error?: string;
  /** Set when the reply may have reached Feishu. Callers must not send again. */
  outcome?: "unknown";
};

export type FeishuReplyDeps = {
  egressLive: boolean;
  fetchImpl?: typeof fetch;
  tokenTimeoutMs?: number;
  replyTimeoutMs?: number;
  liveUntilMs?: LiveUntilMs;
  nowMs?: () => number;
  /** Feishu dedups identical uuids for one hour. */
  uuidMaterial?: string;
};

const MESSAGE_ID_RE = /^om_[A-Za-z0-9]{8,128}$/;
const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;
const MAX_TEXT = 20_000;

/**
 * Reply to the message id stored on the capability. Official API:
 * POST /open-apis/im/v1/messages/:message_id/reply
 * https://open.feishu.cn/document/server-docs/im-v1/message/reply
 * The caller cannot choose chat_id or open_id.
 */
export async function sendFeishuTextReply(
  binding: BindingConfig,
  ctx: RelayContext,
  text: string,
  deps: FeishuReplyDeps
): Promise<FeishuSendResult> {
  if (!deps.egressLive) {
    return { ok: true, dryRun: true, suppressed: "feishu_egress_disabled" };
  }
  if (!liveWindowOpen(deps.liveUntilMs ?? null, deps.nowMs?.() ?? Date.now())) {
    return { ok: false, dryRun: false, error: "live_window_closed" };
  }

  const origin = feishuOrigin(binding.feishuDomain);
  const secret = binding.feishuAppSecret?.trim() ?? "";
  if (!origin || !APP_ID_RE.test(binding.feishuAppId) || secret.length < 8) {
    return { ok: false, dryRun: false, error: "feishu_egress_not_configured" };
  }
  if (!MESSAGE_ID_RE.test(ctx.messageId)) {
    return { ok: false, dryRun: false, error: "feishu_reply_target_invalid" };
  }
  const replyText = text.trim();
  if (!replyText) return { ok: false, dryRun: false, error: "empty_text" };
  if (replyText.length > MAX_TEXT) return { ok: false, dryRun: false, error: "text_too_long" };

  const fetchImpl = deps.fetchImpl ?? fetch;
  const tokenTimeout = deps.tokenTimeoutMs ?? 4_000;
  const replyTimeout = deps.replyTimeoutMs ?? 8_000;

  if (!liveWindowOpen(deps.liveUntilMs ?? null, deps.nowMs?.() ?? Date.now())) {
    return { ok: false, dryRun: false, error: "live_window_closed" };
  }
  const token = await fetchTenantToken(fetchImpl, origin, binding.feishuAppId, secret, tokenTimeout);
  if (!token.ok) return { ok: false, dryRun: false, error: "feishu_token_failed" };

  if (!liveWindowOpen(deps.liveUntilMs ?? null, deps.nowMs?.() ?? Date.now())) {
    return { ok: false, dryRun: false, error: "live_window_closed" };
  }
  const uuid = (await sha256Hex(deps.uuidMaterial ?? ctx.capabilityToken)).slice(0, 50);
  const replyUrl = `${origin}/open-apis/im/v1/messages/${encodeURIComponent(ctx.messageId)}/reply`;
  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      replyUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.token}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          msg_type: "text",
          content: JSON.stringify({ text: replyText }),
          uuid,
        }),
      },
      replyTimeout
    );
  } catch {
    return { ok: false, dryRun: false, error: "feishu_reply_unknown", outcome: "unknown" };
  }

  if (response.status === 429) {
    return { ok: false, dryRun: false, error: "feishu_rate_limited" };
  }
  if (response.status >= 500 || response.status === 408) {
    return { ok: false, dryRun: false, error: "feishu_reply_unknown", outcome: "unknown" };
  }

  let payload: { code?: unknown; data?: { message_id?: unknown } };
  try {
    payload = (await response.json()) as { code?: unknown; data?: { message_id?: unknown } };
  } catch {
    return { ok: false, dryRun: false, error: "feishu_reply_unknown", outcome: "unknown" };
  }
  if (payload.code !== 0) {
    return { ok: false, dryRun: false, error: "feishu_api_error" };
  }
  const feishuMessageId = typeof payload.data?.message_id === "string" ? payload.data.message_id : undefined;
  return { ok: true, dryRun: false, feishuMessageId };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
