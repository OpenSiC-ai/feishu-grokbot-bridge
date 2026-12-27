import type { BindingConfig } from "../config";
import type { StoredInboundImage } from "../types";
import { sniffImageBytes } from "./image-transfer";
import { isFeishuImageKey } from "./outbound-content";
import { feishuOrigin, fetchTenantToken, fetchWithTimeout } from "./tenant";

export const MAX_INBOUND_IMAGES = 9;
export const MAX_INBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
export const INBOUND_IMAGE_TIMEOUT_MS = 12_000;

const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;
const MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]{3,}$/;
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\(([^)\s]+)\)/g;

export type InboundImagePublicError =
  | "feishu_inbound_image_not_configured"
  | "feishu_token_failed"
  | "feishu_inbound_image_permission"
  | "feishu_inbound_image_too_large"
  | "feishu_inbound_image_rejected"
  | "feishu_inbound_image_unavailable";

export type InboundImageFetchDeps = {
  fetchImpl?: typeof fetch;
  tokenTimeoutMs?: number;
  timeoutMs?: number;
};

/**
 * Image keys on one inbound or quoted message, in reading order.
 * Keys stay on the relay. Callers store them against the wake and never dispatch them.
 */
export function extractInboundImageKeys(msgType: string | undefined, content: string | undefined): string[] {
  if (!msgType || !content) return [];
  if (msgType === "image") {
    const key = readImageKeyFromJson(content);
    return key ? [key] : [];
  }
  if (msgType !== "post") return [];
  const parsed = parseContentJson(content);
  if (parsed === undefined) return [];
  const keys: string[] = [];
  collectPostImageKeys(parsed, keys, 0);
  return uniqueKeys(keys).slice(0, MAX_INBOUND_IMAGES);
}

export function storedInboundImages(
  messageId: string,
  keys: string[],
  source: StoredInboundImage["source"]
): StoredInboundImage[] {
  if (!MESSAGE_ID_RE.test(messageId)) return [];
  const stored: StoredInboundImage[] = [];
  for (const imageKey of keys) {
    if (!isFeishuImageKey(imageKey)) continue;
    stored.push({ messageId, imageKey, source });
    if (stored.length >= MAX_INBOUND_IMAGES) break;
  }
  return stored;
}

export function mergeInboundImages(
  current: StoredInboundImage[] | undefined,
  replied: StoredInboundImage[] | undefined
): StoredInboundImage[] {
  const merged: StoredInboundImage[] = [];
  const seen = new Set<string>();
  for (const item of [...(current ?? []), ...(replied ?? [])]) {
    if (!MESSAGE_ID_RE.test(item.messageId) || !isFeishuImageKey(item.imageKey)) continue;
    const id = `${item.messageId}:${item.imageKey}`;
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(item);
    if (merged.length >= MAX_INBOUND_IMAGES) break;
  }
  return merged;
}

export function parseStoredInboundImages(raw: unknown): StoredInboundImage[] | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const stored: StoredInboundImage[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const row = item as { messageId?: unknown; imageKey?: unknown; source?: unknown };
    if (typeof row.messageId !== "string" || typeof row.imageKey !== "string") continue;
    const source = row.source === "replied" ? "replied" : row.source === "inbound" ? "inbound" : undefined;
    if (!source) continue;
    if (!MESSAGE_ID_RE.test(row.messageId) || !isFeishuImageKey(row.imageKey)) continue;
    stored.push({ messageId: row.messageId, imageKey: row.imageKey, source });
    if (stored.length >= MAX_INBOUND_IMAGES) break;
  }
  return stored.length ? stored : undefined;
}

export function serializeStoredInboundImages(images: StoredInboundImage[] | undefined): string | null {
  if (!images?.length) return null;
  return JSON.stringify(
    images.slice(0, MAX_INBOUND_IMAGES).map((item) => ({
      messageId: item.messageId,
      imageKey: item.imageKey,
      source: item.source,
    }))
  );
}

export function inboundImageHint(count: number, includesReplied: boolean): string {
  const scope = includesReplied ? "（含被回复消息里的图片）" : "";
  return `本条含 ${count} 张图片${scope}。调用 feishu_get_inbound_image，传入这次的 relay_capability 和 image_index（从 1 到 ${count}）。不要传 message_id 或 image_key。看完后仍用 feishu_send_reply 回复；本轮不在飞书回答时调用 feishu_skip_reply。`;
}

export async function downloadInboundMessageImage(
  binding: BindingConfig,
  image: StoredInboundImage,
  deps: InboundImageFetchDeps = {}
): Promise<{ ok: true; bytes: Uint8Array; mime: string } | { ok: false; error: InboundImagePublicError }> {
  if (!MESSAGE_ID_RE.test(image.messageId) || !isFeishuImageKey(image.imageKey)) {
    return { ok: false, error: "feishu_inbound_image_unavailable" };
  }
  const origin = feishuOrigin(binding.feishuDomain);
  const secret = binding.feishuAppSecret?.trim() ?? "";
  if (!origin || !APP_ID_RE.test(binding.feishuAppId) || secret.length < 8) {
    return { ok: false, error: "feishu_inbound_image_not_configured" };
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const token = await fetchTenantToken(fetchImpl, origin, binding.feishuAppId, secret, deps.tokenTimeoutMs ?? 4_000);
  if (!token.ok) return { ok: false, error: "feishu_token_failed" };

  const path = `/open-apis/im/v1/messages/${encodeURIComponent(image.messageId)}/resources/${encodeURIComponent(image.imageKey)}?type=image`;
  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      `${origin}${path}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token.token}`,
          "Content-Type": "application/json; charset=utf-8",
        },
      },
      deps.timeoutMs ?? INBOUND_IMAGE_TIMEOUT_MS
    );
  } catch {
    return { ok: false, error: "feishu_inbound_image_unavailable" };
  }

  if (response.status === 401 || response.status === 403) {
    return { ok: false, error: "feishu_inbound_image_permission" };
  }
  if (response.status === 429) return { ok: false, error: "feishu_inbound_image_unavailable" };

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!response.ok || contentType.includes("application/json")) {
    return { ok: false, error: await publicErrorFromJson(response) };
  }

  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_INBOUND_IMAGE_BYTES) {
    return { ok: false, error: "feishu_inbound_image_too_large" };
  }
  const bytes = await readBounded(response);
  if (bytes === "too_large") return { ok: false, error: "feishu_inbound_image_too_large" };
  if (!bytes) return { ok: false, error: "feishu_inbound_image_unavailable" };
  const mime = sniffImageBytes(bytes);
  if (!mime) return { ok: false, error: "feishu_inbound_image_rejected" };
  return { ok: true, bytes, mime };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function publicErrorFromJson(response: Response): Promise<InboundImagePublicError> {
  let payload: { code?: unknown };
  try {
    payload = (await response.json()) as { code?: unknown };
  } catch {
    return response.status === 401 || response.status === 403
      ? "feishu_inbound_image_permission"
      : "feishu_inbound_image_unavailable";
  }
  if (isPermissionCode(payload.code) || payload.code === 234009 || payload.code === 234019) {
    return "feishu_inbound_image_permission";
  }
  if (payload.code === 234037) return "feishu_inbound_image_too_large";
  return "feishu_inbound_image_unavailable";
}

function isPermissionCode(code: unknown): boolean {
  return code === 99991663 || code === 99991672 || code === 40004 || code === 40014;
}

async function readBounded(response: Response): Promise<Uint8Array | "too_large" | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    total += step.value.byteLength;
    if (total > MAX_INBOUND_IMAGE_BYTES) {
      await reader.cancel();
      return "too_large";
    }
    chunks.push(step.value);
  }
  if (total === 0) return undefined;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function readImageKeyFromJson(content: string): string | undefined {
  const parsed = parseContentJson(content);
  if (!isRecord(parsed)) return undefined;
  return usableImageKey(parsed.image_key) ?? usableImageKey(parsed.img_key);
}

function collectPostImageKeys(value: unknown, keys: string[], depth: number): void {
  if (depth > 12 || value == null || keys.length >= MAX_INBOUND_IMAGES) return;
  if (typeof value === "string") {
    collectMarkdownImageKeys(value, keys);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPostImageKeys(item, keys, depth + 1);
    return;
  }
  if (!isRecord(value)) return;

  const locale = unwrapLocale(value);
  if (locale && locale !== value) {
    collectPostImageKeys(locale, keys, depth + 1);
    return;
  }

  const tag = typeof value.tag === "string" ? value.tag : "";
  if (tag === "img" || tag === "image") {
    const key = usableImageKey(value.image_key) ?? usableImageKey(value.img_key);
    if (key) keys.push(key);
  }
  if (tag === "md" || tag === "markdown" || tag === "lark_md") {
    collectMarkdownImageKeys(firstString(value.text, value.content), keys);
  }

  const v2 = value.content_v2;
  const legacy = value.content;
  if (v2 !== undefined) collectPostImageKeys(v2, keys, depth + 1);
  if (legacy !== undefined && legacy !== v2) collectPostImageKeys(legacy, keys, depth + 1);

  for (const [name, child] of Object.entries(value)) {
    if (name === "content" || name === "content_v2") continue;
    if (name === "image_key" || name === "img_key" || name === "file_key") continue;
    collectPostImageKeys(child, keys, depth + 1);
  }
}

function collectMarkdownImageKeys(source: string, keys: string[]): void {
  if (!source) return;
  MARKDOWN_IMAGE_RE.lastIndex = 0;
  for (const match of source.matchAll(MARKDOWN_IMAGE_RE)) {
    const key = usableImageKey(match[1]);
    if (key) keys.push(key);
  }
}

function unwrapLocale(value: Record<string, unknown>): Record<string, unknown> | undefined {
  for (const key of ["zh_cn", "zh_CN", "en_us", "en_US", "ja_jp", "ja_JP"]) {
    const locale = value[key];
    if (isRecord(locale)) return locale;
  }
  return undefined;
}

function parseContentJson(content: string): unknown {
  try {
    const once = JSON.parse(content) as unknown;
    if (typeof once === "string") {
      try {
        return JSON.parse(once) as unknown;
      } catch {
        return once;
      }
    }
    return once;
  } catch {
    return undefined;
  }
}

function usableImageKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return isFeishuImageKey(trimmed) ? trimmed : undefined;
}

function uniqueKeys(keys: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(key);
  }
  return unique;
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
