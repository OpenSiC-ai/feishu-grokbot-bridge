export type ReplyImageInput = {
  url?: string;
  image_key?: string;
  alt?: string;
};

export type ReplyFormat = "auto" | "text" | "markdown";

export type RemoteImageSlot = {
  token: string;
  url: string;
  alt: string;
};

export type OutboundPlan =
  | { kind: "text"; text: string }
  | { kind: "post"; markdown: string; uploads: RemoteImageSlot[] };

const MAX_IMAGES = 4;
const IMAGE_KEY_RE = /^(?:img_[A-Za-z0-9_-]{4,180}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;

const MARKDOWN_SIGNALS = [
  /^#{1,6}\s+\S/m,
  /```/,
  /\*\*[^*\n]+\*\*/,
  /~~[^~\n]+~~/,
  /\[[^\]\n]+\]\(https:\/\/[^)\s]+\)/,
  /!\[[^\]]*\]\([^)\s]+\)/,
  /^>\s+\S/m,
  /^[-*+]\s+\S/m,
  /^\d+\.\s+\S/m,
  /^\|.+\|\s*$/m,
  /^- \[[ xX]\]\s+/m,
];

export function planOutboundReply(
  text: string,
  images: ReplyImageInput[] | undefined,
  format: ReplyFormat | undefined
): { ok: true; plan: OutboundPlan } | { ok: false; error: string } {
  const mode = format ?? "auto";
  if (mode !== "auto" && mode !== "text" && mode !== "markdown") return { ok: false, error: "invalid_format" };
  const body = text.trim();
  const extra = images ?? [];
  if (extra.length > MAX_IMAGES) return { ok: false, error: "feishu_image_rejected" };
  if (!body && extra.length === 0) return { ok: false, error: "empty_text" };
  if (body.length > 20_000) return { ok: false, error: "text_too_long" };

  const forcePlain = mode === "text" && extra.length === 0;
  const wantsRich = mode === "markdown" || extra.length > 0 || (mode === "auto" && looksLikeMarkdown(body));
  if (forcePlain || !wantsRich) return { ok: true, plan: { kind: "text", text: body } };

  const uploads: RemoteImageSlot[] = [];
  const seenUrls = new Map<string, string>();
  let rejected = false;
  let markdown = body.replace(MARKDOWN_IMAGE_RE, (_full, alt: string, target: string) => {
    const placed = placeImage(alt, target, uploads, seenUrls);
    if (!placed.ok) {
      rejected = true;
      return "";
    }
    return placed.markdown;
  });
  if (rejected) return { ok: false, error: "feishu_image_rejected" };

  const appended: string[] = [];
  for (const image of extra) {
    const placed = placeImage(image.alt ?? "", image.image_key || image.url || "", uploads, seenUrls);
    if (!placed.ok) return { ok: false, error: "feishu_image_rejected" };
    appended.push(placed.markdown);
  }
  if (uploads.length + countKeys(markdown, appended) > MAX_IMAGES) return { ok: false, error: "feishu_image_rejected" };
  if (appended.length) markdown = [markdown.trim(), ...appended].filter(Boolean).join("\n\n");
  if (!markdown.trim()) return { ok: false, error: "empty_text" };
  return { ok: true, plan: { kind: "post", markdown, uploads } };
}

export function applyUploadedImages(markdown: string, uploads: Array<{ token: string; imageKey: string; alt: string }>): string {
  let next = markdown;
  for (const upload of uploads) {
    next = next.split(upload.token).join(`![${upload.alt}](${upload.imageKey})`);
  }
  return next;
}

export function isPublicImageUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== "443") return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }
  if (host === "metadata.google.internal" || host === "metadata.google") return false;
  return !isBlockedAddress(host);
}

export function isFeishuImageKey(value: string): boolean {
  return IMAGE_KEY_RE.test(value);
}

function placeImage(
  alt: string,
  target: string,
  uploads: RemoteImageSlot[],
  seenUrls: Map<string, string>
): { ok: true; markdown: string } | { ok: false } {
  const safeAlt = sanitizeAlt(alt);
  if (isFeishuImageKey(target)) return { ok: true, markdown: `![${safeAlt}](${target})` };
  if (!isPublicImageUrl(target)) return { ok: false };
  const existing = seenUrls.get(target);
  if (existing) return { ok: true, markdown: existing };
  if (uploads.length >= MAX_IMAGES) return { ok: false };
  const token = `\u0001IMG${uploads.length}\u0001`;
  uploads.push({ token, url: target, alt: safeAlt });
  seenUrls.set(target, token);
  return { ok: true, markdown: token };
}

function countKeys(markdown: string, appended: string[]): number {
  const source = `${markdown}\n${appended.join("\n")}`;
  return [...source.matchAll(/!\[[^\]]*\]\((img_[A-Za-z0-9_-]+|[0-9a-f-]{36})\)/gi)].length;
}

function looksLikeMarkdown(text: string): boolean {
  return MARKDOWN_SIGNALS.some((pattern) => pattern.test(text));
}

function sanitizeAlt(alt: string): string {
  const cleaned = alt.replace(/[[\]()\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return cleaned || "图片";
}

function isBlockedAddress(host: string): boolean {
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const parts = ipv4.slice(1).map((part) => Number(part));
    if (parts.some((part) => part > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  const ipv6 = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!ipv6.includes(":")) return false;
  const lower = ipv6.toLowerCase();
  if (lower === "::" || lower === "::1") return true;
  if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (lower.startsWith("::ffff:")) return isBlockedAddress(lower.slice("::ffff:".length));
  return false;
}
