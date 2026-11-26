import type { BindingConfig } from "../config";
import { liveWindowOpen, type LiveUntilMs } from "../lib/live-window";
import type { RelayContext } from "../types";
import { downloadPublicImage, uploadMessageImage } from "./image-transfer";
import { applyUploadedImages, planOutboundReply, type ReplyFormat, type ReplyImageInput } from "./outbound-content";
import { feishuOrigin, fetchTenantToken, fetchWithTimeout } from "./tenant";

export type FeishuSendResult = {
  ok: boolean;
  dryRun: boolean;
  suppressed?: string;
  feishuMessageId?: string;
  /** Text stored as the assistant turn. Image URLs are replaced with image keys. */
  storedText?: string;
  /** Chat id returned by the send-message API, when present. */
  chatId?: string;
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
  const sent = await deliverFeishuReply(binding, ctx, { msg_type: "text", content: { text: replyText } }, deps);
  return sent.ok ? { ...sent, storedText: replyText } : sent;
}

export async function sendFeishuComposedReply(
  binding: BindingConfig,
  ctx: RelayContext,
  args: { text: string; format?: ReplyFormat; images?: ReplyImageInput[] },
  deps: FeishuReplyDeps
): Promise<FeishuSendResult> {
  const planned = planOutboundReply(args.text, args.images, args.format);
  if (!planned.ok) return { ok: false, dryRun: false, error: planned.error };
  if (!deps.egressLive) return { ok: true, dryRun: true, suppressed: "feishu_egress_disabled", storedText: args.text.trim() };
  if (planned.plan.kind === "text") return sendFeishuTextReply(binding, ctx, planned.plan.text, deps);

  const fetchImpl = deps.fetchImpl ?? fetch;
  const resolved: Array<{ token: string; imageKey: string; alt: string }> = [];
  for (const slot of planned.plan.uploads) {
    const downloaded = await downloadPublicImage(slot.url, fetchImpl, deps.replyTimeoutMs ?? 8_000);
    if (!downloaded.ok) return { ok: false, dryRun: false, error: downloaded.error };
    const uploaded = await uploadMessageImage(binding, downloaded.bytes, downloaded.mime, {
      fetchImpl,
      tokenTimeoutMs: deps.tokenTimeoutMs,
      timeoutMs: deps.replyTimeoutMs,
    });
    if (!uploaded.ok) return { ok: false, dryRun: false, error: uploaded.error };
    resolved.push({ token: slot.token, imageKey: uploaded.imageKey, alt: slot.alt });
  }
  const markdown = applyUploadedImages(planned.plan.markdown, resolved);
  if (!markdown.trim() || markdown.includes("\u0001IMG")) {
    return { ok: false, dryRun: false, error: "feishu_image_upload_failed" };
  }
  const sent = await deliverFeishuReply(
    binding,
    ctx,
    { msg_type: "post", content: { zh_cn: { content: [[{ tag: "md", text: markdown }]] } } },
    deps
  );
  return sent.ok ? { ...sent, storedText: markdown } : sent;
}

async function deliverFeishuReply(
  binding: BindingConfig,
  ctx: RelayContext,
  message: { msg_type: "text" | "post"; content: unknown },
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
          msg_type: message.msg_type,
          content: JSON.stringify(message.content),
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
