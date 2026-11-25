import type { BindingConfig } from "../config";
import { liveWindowOpen, type LiveUntilMs } from "../lib/live-window";
import type { RelayContext } from "../types";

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
};

/** Shown immediately, then replaced by the routine's answer when Feishu still allows edits. */
export const PLACEHOLDER_TEXT = "已收到，正在思考…";

const FEISHU_ORIGINS = new Set(["https://open.feishu.cn", "https://open.larksuite.com"]);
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
  const uuid = (await sha256Hex(ctx.capabilityToken)).slice(0, 50);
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

/**
 * Edit a message this bot already sent. Official API:
 * PUT /open-apis/im/v1/messages/:message_id
 * https://open.feishu.cn/document/server-docs/im-v1/message/update
 * 230075 means the enterprise edit window has passed. 230072 means the 20-edit cap.
 * Callers must not send a second message after either result.
 */
export async function editFeishuTextMessage(
  binding: BindingConfig,
  messageId: string,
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
  if (!MESSAGE_ID_RE.test(messageId)) {
    return { ok: false, dryRun: false, error: "feishu_reply_target_invalid" };
  }
  const replyText = text.trim();
  if (!replyText) return { ok: false, dryRun: false, error: "empty_text" };
  if (replyText.length > MAX_TEXT) return { ok: false, dryRun: false, error: "text_too_long" };

  const fetchImpl = deps.fetchImpl ?? fetch;
  if (!liveWindowOpen(deps.liveUntilMs ?? null, deps.nowMs?.() ?? Date.now())) {
    return { ok: false, dryRun: false, error: "live_window_closed" };
  }
  const token = await fetchTenantToken(fetchImpl, origin, binding.feishuAppId, secret, deps.tokenTimeoutMs ?? 4_000);
  if (!token.ok) return { ok: false, dryRun: false, error: "feishu_token_failed" };

  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      `${origin}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token.token}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          msg_type: "text",
          content: JSON.stringify({ text: replyText }),
        }),
      },
      deps.replyTimeoutMs ?? 8_000
    );
  } catch {
    return { ok: false, dryRun: false, error: "feishu_edit_unknown", outcome: "unknown" };
  }
  if (response.status === 429) return { ok: false, dryRun: false, error: "feishu_rate_limited" };
  if (response.status >= 500 || response.status === 408) {
    return { ok: false, dryRun: false, error: "feishu_edit_unknown", outcome: "unknown" };
  }
  let payload: { code?: unknown };
  try {
    payload = (await response.json()) as { code?: unknown };
  } catch {
    return { ok: false, dryRun: false, error: "feishu_edit_unknown", outcome: "unknown" };
  }
  if (payload.code === 230075 || payload.code === 230072) {
    return { ok: false, dryRun: false, error: "feishu_edit_expired" };
  }
  if (payload.code !== 0) return { ok: false, dryRun: false, error: "feishu_edit_rejected" };
  return { ok: true, dryRun: false, feishuMessageId: messageId };
}

function feishuOrigin(domain: string | undefined): string | undefined {
  const origin = (domain ?? "").trim().replace(/\/+$/, "");
  if (FEISHU_ORIGINS.has(origin)) return origin;
  try {
    const url = new URL(origin);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    if (url.protocol === "http:" && loopback && url.port) return url.origin;
  } catch {
    return undefined;
  }
  return undefined;
}

/** Each live reply requests a new tenant token. There is no token cache. */
async function fetchTenantToken(
  fetchImpl: typeof fetch,
  origin: string,
  appId: string,
  appSecret: string,
  timeoutMs: number
): Promise<{ ok: true; token: string } | { ok: false }> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      `${origin}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      },
      timeoutMs
    );
  } catch {
    return { ok: false };
  }
  if (!response.ok) return { ok: false };
  try {
    const payload = (await response.json()) as { code?: unknown; tenant_access_token?: unknown };
    if (payload.code !== 0 || typeof payload.tenant_access_token !== "string" || !payload.tenant_access_token) {
      return { ok: false };
    }
    return { ok: true, token: payload.tenant_access_token };
  } catch {
    return { ok: false };
  }
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
