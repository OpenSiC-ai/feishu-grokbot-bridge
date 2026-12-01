import type { BindingConfig } from "../config";
import type { LiveUntilMs } from "../lib/live-window";
import { scrubFeishuContent } from "../relay/owner-code";
import { CHAT_ID_RE, OPEN_ID_RE, type ResolvedDirectTarget } from "../relay/direct-target";
import { downloadPublicImage, uploadMessageImage } from "./image-transfer";
import { applyUploadedImages, planOutboundReply, type ReplyFormat, type ReplyImageInput } from "./outbound-content";
import { feishuOrigin, fetchTenantToken, fetchWithTimeout } from "./tenant";
import { guardOutboundParts, type FeishuSendResult } from "./reply";

export type FeishuDirectDeps = {
  egressLive: boolean;
  fetchImpl?: typeof fetch;
  tokenTimeoutMs?: number;
  replyTimeoutMs?: number;
  /** Ignored. Time-window gating has been removed. */
  liveUntilMs?: LiveUntilMs;
  nowMs?: () => number;
  /** Feishu dedups identical uuids for one hour. */
  uuidMaterial: string;
  /** Open owner challenge. Stripped or blocked before any Feishu POST. Never logged. */
  openOwnerCode?: string;
};

const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;
const MAX_TEXT = 20_000;

export async function sendFeishuComposedDirect(
  binding: BindingConfig,
  target: ResolvedDirectTarget,
  args: { text: string; format?: ReplyFormat; images?: ReplyImageInput[] },
  deps: FeishuDirectDeps
): Promise<FeishuSendResult> {
  const guarded = guardOutboundParts(args.text, args.images, deps.openOwnerCode);
  if (!guarded.ok) return { ok: false, dryRun: !deps.egressLive, error: guarded.error };
  const planned = planOutboundReply(guarded.text, guarded.images, args.format);
  if (!planned.ok) return { ok: false, dryRun: false, error: planned.error };
  if (!deps.egressLive) {
    return { ok: true, dryRun: true, suppressed: "feishu_egress_disabled", storedText: guarded.text };
  }
  if (planned.plan.kind === "text") {
    return deliverFeishuDirect(binding, target, { msg_type: "text", content: { text: planned.plan.text } }, deps, planned.plan.text);
  }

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
  return deliverFeishuDirect(
    binding,
    target,
    { msg_type: "post", content: { zh_cn: { content: [[{ tag: "md", text: markdown }]] } } },
    deps,
    markdown
  );
}

async function deliverFeishuDirect(
  binding: BindingConfig,
  target: ResolvedDirectTarget,
  message: { msg_type: "text" | "post"; content: unknown },
  deps: FeishuDirectDeps,
  storedText: string
): Promise<FeishuSendResult> {
  const guarded = scrubFeishuContent(message.content, deps.openOwnerCode);
  if (!guarded.ok) return { ok: false, dryRun: false, error: guarded.error, storedText };
  const safeMessage = { ...message, content: guarded.content };
  if (!deps.egressLive) {
    return { ok: true, dryRun: true, suppressed: "feishu_egress_disabled", storedText };
  }
  if (target.receiveIdType === "open_id" && !OPEN_ID_RE.test(target.receiveId)) {
    return { ok: false, dryRun: false, error: "feishu_direct_target_invalid" };
  }
  if (target.receiveIdType === "chat_id" && !CHAT_ID_RE.test(target.receiveId)) {
    return { ok: false, dryRun: false, error: "feishu_direct_target_invalid" };
  }

  const origin = feishuOrigin(binding.feishuDomain);
  const secret = binding.feishuAppSecret?.trim() ?? "";
  if (!origin || !APP_ID_RE.test(binding.feishuAppId) || secret.length < 8) {
    return { ok: false, dryRun: false, error: "feishu_egress_not_configured" };
  }
  if (storedText.length > MAX_TEXT) return { ok: false, dryRun: false, error: "text_too_long" };

  const fetchImpl = deps.fetchImpl ?? fetch;
  const tokenTimeout = deps.tokenTimeoutMs ?? 4_000;
  const replyTimeout = deps.replyTimeoutMs ?? 8_000;

  const token = await fetchTenantToken(fetchImpl, origin, binding.feishuAppId, secret, tokenTimeout);
  if (!token.ok) return { ok: false, dryRun: false, error: "feishu_token_failed" };

  const uuid = (await sha256Hex(deps.uuidMaterial)).slice(0, 50);
  const sendUrl = `${origin}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(target.receiveIdType)}`;
  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      sendUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.token}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          receive_id: target.receiveId,
          msg_type: safeMessage.msg_type,
          content: JSON.stringify(safeMessage.content),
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

  let payload: { code?: unknown; data?: { message_id?: unknown; chat_id?: unknown } };
  try {
    payload = (await response.json()) as { code?: unknown; data?: { message_id?: unknown; chat_id?: unknown } };
  } catch {
    return { ok: false, dryRun: false, error: "feishu_reply_unknown", outcome: "unknown" };
  }
  if (payload.code !== 0) {
    return { ok: false, dryRun: false, error: publicDirectApiError(payload.code) };
  }
  const feishuMessageId = typeof payload.data?.message_id === "string" ? payload.data.message_id : undefined;
  const chatId = typeof payload.data?.chat_id === "string" ? payload.data.chat_id : undefined;
  return { ok: true, dryRun: false, feishuMessageId, storedText, ...(chatId ? { chatId } : {}) };
}

function publicDirectApiError(code: unknown): string {
  if (code === 230002) return "feishu_bot_not_in_group";
  if (code === 230013) return "feishu_no_availability";
  if (code === 230053) return "feishu_user_stopped_bot";
  return "feishu_api_error";
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
