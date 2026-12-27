import type { BindingConfig } from "../config";
import { feishuOrigin, fetchTenantToken, fetchWithTimeout } from "./tenant";
import { isFeishuImageKey, isPublicImageUrl } from "./outbound-content";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;

export async function downloadPublicImage(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<{ ok: true; bytes: Uint8Array; mime: string } | { ok: false; error: string }> {
  let current = url;
  for (let hop = 0; hop < 3; hop += 1) {
    if (!isPublicImageUrl(current)) return { ok: false, error: "feishu_image_rejected" };
    let response: Response;
    try {
      response = await fetchWithTimeout(fetchImpl, current, { method: "GET", redirect: "manual" }, timeoutMs);
    } catch {
      return { ok: false, error: "feishu_image_rejected" };
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return { ok: false, error: "feishu_image_rejected" };
      try {
        current = new URL(location, current).toString();
      } catch {
        return { ok: false, error: "feishu_image_rejected" };
      }
      continue;
    }
    if (!response.ok || !response.body) return { ok: false, error: "feishu_image_rejected" };
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) return { ok: false, error: "feishu_image_rejected" };
    const bytes = await readBounded(response);
    if (!bytes) return { ok: false, error: "feishu_image_rejected" };
    const mime = sniffImageBytes(bytes);
    if (!mime) return { ok: false, error: "feishu_image_rejected" };
    return { ok: true, bytes, mime };
  }
  return { ok: false, error: "feishu_image_rejected" };
}

export async function uploadMessageImage(
  binding: BindingConfig,
  bytes: Uint8Array,
  mime: string,
  deps: { fetchImpl: typeof fetch; tokenTimeoutMs?: number; timeoutMs?: number }
): Promise<{ ok: true; imageKey: string } | { ok: false; error: string }> {
  const origin = feishuOrigin(binding.feishuDomain);
  const secret = binding.feishuAppSecret?.trim() ?? "";
  if (!origin || !APP_ID_RE.test(binding.feishuAppId) || secret.length < 8) {
    return { ok: false, error: "feishu_egress_not_configured" };
  }
  const token = await fetchTenantToken(
    deps.fetchImpl,
    origin,
    binding.feishuAppId,
    secret,
    deps.tokenTimeoutMs ?? 4_000
  );
  if (!token.ok) return { ok: false, error: "feishu_token_failed" };
  const form = new FormData();
  form.append("image_type", "message");
  form.append("image", new Blob([bytes], { type: mime }), fileName(mime));
  let response: Response;
  try {
    response = await fetchWithTimeout(
      deps.fetchImpl,
      `${origin}/open-apis/im/v1/images`,
      { method: "POST", headers: { Authorization: `Bearer ${token.token}` }, body: form },
      deps.timeoutMs ?? 8_000
    );
  } catch {
    return { ok: false, error: "feishu_image_upload_failed" };
  }
  if (response.status === 429) return { ok: false, error: "feishu_rate_limited" };
  let payload: { code?: unknown; data?: { image_key?: unknown } };
  try {
    payload = (await response.json()) as { code?: unknown; data?: { image_key?: unknown } };
  } catch {
    return { ok: false, error: "feishu_image_upload_failed" };
  }
  if (payload.code === 99991663 || payload.code === 99991672) return { ok: false, error: "feishu_image_permission" };
  if (payload.code !== 0) return { ok: false, error: "feishu_image_upload_failed" };
  const imageKey = typeof payload.data?.image_key === "string" ? payload.data.image_key : "";
  if (!isFeishuImageKey(imageKey)) return { ok: false, error: "feishu_image_upload_failed" };
  return { ok: true, imageKey };
}

async function readBounded(response: Response): Promise<Uint8Array | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    total += step.value.byteLength;
    if (total > MAX_IMAGE_BYTES) {
      await reader.cancel();
      return undefined;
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

export function sniffImageBytes(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "image/webp";
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) return "image/x-icon";
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 0x2a))
  ) {
    return "image/tiff";
  }
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === "ftyp") {
    const brand = ascii(bytes, 8, 4).toLowerCase();
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand)) return "image/heic";
  }
  return undefined;
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.slice(start, start + length));
}

function fileName(mime: string): string {
  if (mime === "image/jpeg") return "image.jpg";
  if (mime === "image/png") return "image.png";
  if (mime === "image/gif") return "image.gif";
  if (mime === "image/webp") return "image.webp";
  if (mime === "image/bmp") return "image.bmp";
  if (mime === "image/tiff") return "image.tiff";
  if (mime === "image/heic") return "image.heic";
  return "image.bin";
}
