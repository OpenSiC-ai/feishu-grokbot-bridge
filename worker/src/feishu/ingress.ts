import type { BindingConfig, RelayConfig } from "../config";
import { jsonResponse } from "../http/auth";
import { safeJsonForLog } from "../lib/redact";
import type { RelayOrchestrator } from "../relay/orchestrator";
import { FeishuCryptoError, decryptFeishuEncrypt, feishuSignatureHex, timingSafeEqualString } from "./crypto";
import { parseImMessageReceiveV1 } from "./message-parse";
import { TASK_UPDATE_EVENT } from "./task-event";
import { bindingIngressSecrets, describeFeishuIngress } from "./readiness";

const BINDING_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_BODY_BYTES = 256 * 1024;
/**
 * Feishu retries a failed push at 15s, 5min, 1h, and 6h.
 * Allow that schedule plus an hour of clock skew. Older captures fail signature checks.
 */
export const SIGNATURE_MAX_SKEW_SEC = 7 * 60 * 60;

export type FeishuIngressArgs = {
  request: Request;
  bindingIdFromPath: string;
  config: RelayConfig;
  createOrchestrator: () => RelayOrchestrator;
  nowMs?: number;
};

function header(request: Request, name: string): string {
  return (request.headers.get(name) ?? "").trim();
}

type SignatureHeaders = {
  timestamp: string;
  nonce: string;
  signature: string;
  /** True when any of the three Lark signature headers is non-empty. */
  present: boolean;
};

function signatureHeaders(request: Request): SignatureHeaders {
  const timestamp = header(request, "x-lark-request-timestamp");
  const nonce = header(request, "x-lark-request-nonce");
  const signature = header(request, "x-lark-signature").toLowerCase();
  return { timestamp, nonce, signature, present: Boolean(timestamp || nonce || signature) };
}

async function signatureOk(args: {
  headers: SignatureHeaders;
  rawBody: string;
  encryptKey: string;
  nowMs: number;
}): Promise<boolean> {
  const { timestamp, nonce, signature } = args.headers;
  if (!/^[0-9]{10}$/.test(timestamp)) return false;
  if (nonce.length < 1 || nonce.length > 128) return false;
  if (!/^[0-9a-f]{64}$/.test(signature)) return false;
  const nowSec = Math.floor(args.nowMs / 1000);
  if (Math.abs(nowSec - Number(timestamp)) > SIGNATURE_MAX_SKEW_SEC) return false;
  const expected = await feishuSignatureHex(timestamp, nonce, args.encryptKey, args.rawBody);
  return timingSafeEqualString(expected, signature);
}

/**
 * Official URL check (发送事件至开发者服务器 → 响应处理示例).
 * Encrypted body decrypts to exactly challenge + token + type=url_verification.
 * The signature section says checks apply to events, 「不包括请求网址校验」.
 * Extra keys are not this shape: a business event cannot borrow `type` to skip signing.
 */
function isOfficialUrlVerification(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const keys = Object.keys(payload);
  if (keys.length !== 3) return false;
  if (!keys.includes("challenge") || !keys.includes("token") || !keys.includes("type")) return false;
  return (payload as { type?: unknown }).type === "url_verification";
}

function tokensMatch(provided: unknown, expected: string): boolean {
  return typeof provided === "string" && provided.length > 0 && timingSafeEqualString(provided, expected);
}

function failClosed(config: RelayConfig, binding: BindingConfig): Response {
  return jsonResponse(
    {
      error: "feishu_ingress_fail_closed",
      feishu_crypto_ingress: describeFeishuIngress(config, binding),
    },
    503
  );
}

export async function handleFeishuEventsRequest(args: FeishuIngressArgs): Promise<Response> {
  if (args.request.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }
  if (!BINDING_ID_RE.test(args.bindingIdFromPath)) {
    return jsonResponse({ error: "unknown_binding" }, 404);
  }
  const binding = args.config.bindings.find((item) => item.bindingId === args.bindingIdFromPath);
  if (!binding) return jsonResponse({ error: "unknown_binding" }, 404);

  const readiness = describeFeishuIngress(args.config, binding);
  if (readiness.status !== "configured_unverified") return failClosed(args.config, binding);

  const contentType = header(args.request, "content-type");
  if (contentType && !contentType.toLowerCase().includes("application/json")) {
    return jsonResponse({ error: "unsupported_media_type" }, 415);
  }

  const secrets = bindingIngressSecrets(args.config, binding);
  if (!secrets.encryptKey || !secrets.verificationToken || !secrets.botOpenId) return failClosed(args.config, binding);
  const encryptKey = secrets.encryptKey;
  const verificationToken = secrets.verificationToken;
  const botOpenId = secrets.botOpenId;
  const nowMs = args.nowMs ?? Date.now();

  let rawBody: string;
  try {
    rawBody = await args.request.text();
  } catch {
    return jsonResponse({ error: "invalid_body" }, 400);
  }
  if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
    return jsonResponse({ error: "body_too_large" }, 413);
  }

  const sig = signatureHeaders(args.request);
  if (sig.present && !(await signatureOk({ headers: sig, rawBody, encryptKey, nowMs }))) {
    return jsonResponse({ error: "signature_invalid" }, 401);
  }

  let envelope: unknown;
  try {
    envelope = JSON.parse(rawBody) as unknown;
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }
  const encrypt =
    envelope && typeof envelope === "object" && "encrypt" in envelope
      ? (envelope as { encrypt?: unknown }).encrypt
      : undefined;
  if (typeof encrypt !== "string" || !encrypt) {
    return jsonResponse({ error: "encrypt_field_required" }, 400);
  }

  let plaintext: string;
  try {
    plaintext = await decryptFeishuEncrypt(encryptKey, encrypt);
  } catch (error) {
    if (error instanceof FeishuCryptoError) return jsonResponse({ error: "decrypt_failed" }, 400);
    return jsonResponse({ error: "decrypt_failed" }, 400);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(plaintext) as unknown;
  } catch {
    return jsonResponse({ error: "plaintext_not_json" }, 400);
  }
  if (!payload || typeof payload !== "object") {
    return jsonResponse({ error: "plaintext_not_json" }, 400);
  }

  const record = payload as {
    type?: unknown;
    token?: unknown;
    challenge?: unknown;
    schema?: unknown;
    header?: { token?: unknown; app_id?: unknown; event_type?: unknown; event_id?: unknown; tenant_key?: unknown };
    event?: unknown;
  };

  if (isOfficialUrlVerification(payload)) {
    if (!tokensMatch(record.token, verificationToken)) {
      return jsonResponse({ error: "verification_token_mismatch" }, 401);
    }
    if (typeof record.challenge !== "string" || !CHALLENGE_RE.test(record.challenge)) {
      return jsonResponse({ error: "invalid_challenge" }, 400);
    }
    console.log(safeJsonForLog({ msg: "feishu_ingress", binding_id: binding.bindingId, action: "url_verification" }));
    return jsonResponse({ challenge: record.challenge });
  }

  if (!sig.present) {
    return jsonResponse({ error: "signature_invalid" }, 401);
  }

  if (record.type === "url_verification") {
    return jsonResponse({ error: "url_verification_rejected" }, 400);
  }

  if (record.schema !== "2.0" || !record.header || typeof record.header !== "object") {
    return jsonResponse({ ok: true, action: "ignored", detail: "unrecognized_payload" });
  }
  if (!tokensMatch(record.header.token, verificationToken)) {
    return jsonResponse({ error: "verification_token_mismatch" }, 401);
  }
  if (record.header.app_id !== binding.feishuAppId) {
    return jsonResponse({ error: "app_id_mismatch" }, 401);
  }
  if (record.header.event_type === TASK_UPDATE_EVENT) {
    const orchestrator = args.createOrchestrator();
    const result = await orchestrator.handleFeishuTaskEvent({
      feishuAppId: binding.feishuAppId,
      botOpenId,
      header: record.header,
      event: record.event,
    });
    console.log(
      safeJsonForLog({
        msg: "feishu_ingress",
        binding_id: binding.bindingId,
        action: result.action,
        detail: result.detail,
      })
    );
    if (result.action === "duplicate") return jsonResponse({ ok: true, action: "duplicate" });
    if (result.action === "failed") return jsonResponse({ ok: false, error: "dispatch_failed" }, 500);
    if (result.action === "skipped" || result.action === "ignored") {
      return jsonResponse({ ok: true, action: result.action, detail: result.detail ?? result.action });
    }
    if (result.action === "accepted") return jsonResponse({ ok: true, action: "accepted" });
    return jsonResponse({ ok: true, action: "dispatched", detail: result.detail });
  }
  if (record.header.event_type !== "im.message.receive_v1") {
    return jsonResponse({ ok: true, action: "ignored", detail: "unsupported_event" });
  }

  const parsed = parseImMessageReceiveV1(record.event, botOpenId);
  if (!parsed.ok) {
    console.log(
      safeJsonForLog({
        msg: "feishu_ingress",
        binding_id: binding.bindingId,
        action: "skipped",
        detail: parsed.reason,
      })
    );
    return jsonResponse({ ok: true, action: "skipped", detail: parsed.reason });
  }

  const result = await args.createOrchestrator().handleFeishuMessage(binding.feishuAppId, parsed.message);
  console.log(
    safeJsonForLog({
      msg: "feishu_ingress",
      binding_id: binding.bindingId,
      action: result.action,
      detail: result.detail,
    })
  );

  if (result.action === "duplicate") return jsonResponse({ ok: true, action: "duplicate" });
  if (result.action === "consumed") {
    return jsonResponse({ ok: true, action: "consumed", detail: result.detail ?? "consumed" });
  }
  if (result.action === "skipped") {
    return jsonResponse({ ok: true, action: "skipped", detail: result.detail ?? "skipped" });
  }
  if (result.action === "failed") return jsonResponse({ ok: false, error: "dispatch_failed" }, 500);
  return jsonResponse({ ok: true, action: "dispatched", detail: result.detail });
}
