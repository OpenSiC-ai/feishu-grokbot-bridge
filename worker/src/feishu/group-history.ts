import type { BindingConfig } from "../config";
import type { ParsedFeishuMessage, StoredInboundImage } from "../types";
import { extractInboundImageKeys, storedInboundImages } from "./inbound-images";
import { fetchTenantToken, fetchWithTimeout, feishuOrigin } from "./tenant";

export const GROUP_HISTORY_PAGE_SIZE = 20;
export const GROUP_RECENT_MAX_CHARS = 4_000;
export const GROUP_RECENT_ITEM_MAX_CHARS = 400;
export const REPLIED_TO_MAX_CHARS = 800;

const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;
const MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]{3,}$/;
const RAW_ID_RE = /^(ou_|oc_|om_|on_|cli_|ud_)[A-Za-z0-9_-]{3,}$/i;

export type GroupHistoryPublicError = "feishu_group_history_permission" | "feishu_group_history_unavailable";

export type GroupContextLine = {
  speaker: string;
  text: string;
};

export type GroupMentionContext = {
  group_recent?: GroupContextLine[];
  replied_to?: GroupContextLine;
  group_history_error?: GroupHistoryPublicError;
  /** Image refs from the quoted parent. Not copied into the dispatch JSON. */
  repliedImages?: StoredInboundImage[];
};

export type GroupHistoryDeps = {
  fetchImpl?: typeof fetch;
  tokenTimeoutMs?: number;
  requestTimeoutMs?: number;
  botOpenId?: string;
};

export function isFeishuGroupHistoryUrl(url: string): boolean {
  if (/\/open-apis\/im\/v1\/messages\/om_[^/?]+(\?|$)/.test(url)) return true;
  if (!/\/open-apis\/im\/v1\/messages(\?|$)/.test(url)) return false;
  return url.includes("container_id_type=");
}

export async function loadGroupMentionContext(
  binding: BindingConfig,
  parsed: ParsedFeishuMessage,
  deps: GroupHistoryDeps = {}
): Promise<GroupMentionContext> {
  if (parsed.chatKind !== "group" || !parsed.mentionedBot) return {};

  const origin = feishuOrigin(binding.feishuDomain);
  const secret = binding.feishuAppSecret?.trim() ?? "";
  if (!origin || !APP_ID_RE.test(binding.feishuAppId) || secret.length < 8) {
    return { group_history_error: "feishu_group_history_unavailable" };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const token = await fetchTenantToken(fetchImpl, origin, binding.feishuAppId, secret, deps.tokenTimeoutMs ?? 4_000);
  if (!token.ok) return { group_history_error: "feishu_group_history_unavailable" };

  const timeoutMs = deps.requestTimeoutMs ?? 8_000;
  const recent = await listRecentMessages(fetchImpl, origin, token.token, parsed.chatId, timeoutMs);
  const result: GroupMentionContext = {};
  if (!recent.ok) result.group_history_error = recent.error;
  else {
    const lines = recent.items
      .filter((item) => !item.deleted && item.messageId !== parsed.messageId)
      .map((item) => toContextLine(item, parsed, deps.botOpenId, GROUP_RECENT_ITEM_MAX_CHARS))
      .filter((line): line is GroupContextLine => Boolean(line));
    const bounded = boundRecentLines(lines);
    if (bounded.length) result.group_recent = bounded;
  }

  if (parsed.parentId && MESSAGE_ID_RE.test(parsed.parentId) && parsed.parentId !== parsed.messageId) {
    const parent = await getMessage(fetchImpl, origin, token.token, parsed.parentId, timeoutMs);
    if (!parent.ok) {
      if (!result.group_history_error) result.group_history_error = parent.error;
    } else if (!parent.item.deleted) {
      const line = toContextLine(parent.item, parsed, deps.botOpenId, REPLIED_TO_MAX_CHARS);
      if (line) result.replied_to = line;
      const repliedImages = storedInboundImages(
        parent.item.messageId,
        extractInboundImageKeys(parent.item.msgType, parent.item.content),
        "replied"
      );
      if (repliedImages.length) result.repliedImages = repliedImages;
    }
  }

  return result;
}

export type DirectReplyContext = {
  replied_to?: GroupContextLine;
  error?: GroupHistoryPublicError;
  /** Image refs from the quoted parent. Not copied into the dispatch JSON. */
  repliedImages?: StoredInboundImage[];
};

/**
 * P2P quote-reply only. Fetches the parent message by id.
 * Does not list chat history and does not fill group_recent.
 * A deleted parent is omitted, matching the group path.
 */
export async function loadDirectReplyContext(
  binding: BindingConfig,
  parsed: ParsedFeishuMessage,
  deps: GroupHistoryDeps = {}
): Promise<DirectReplyContext> {
  if (parsed.chatKind !== "p2p") return {};
  if (!parsed.parentId || !MESSAGE_ID_RE.test(parsed.parentId) || parsed.parentId === parsed.messageId) {
    return {};
  }

  const origin = feishuOrigin(binding.feishuDomain);
  const secret = binding.feishuAppSecret?.trim() ?? "";
  if (!origin || !APP_ID_RE.test(binding.feishuAppId) || secret.length < 8) {
    return { error: "feishu_group_history_unavailable" };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const token = await fetchTenantToken(fetchImpl, origin, binding.feishuAppId, secret, deps.tokenTimeoutMs ?? 4_000);
  if (!token.ok) return { error: "feishu_group_history_unavailable" };

  const parent = await getMessage(fetchImpl, origin, token.token, parsed.parentId, deps.requestTimeoutMs ?? 8_000);
  if (!parent.ok) {
    if (parent.deleted) return {};
    return { error: parent.error };
  }
  if (parent.item.deleted) return {};
  const line = toContextLine(parent.item, parsed, deps.botOpenId, REPLIED_TO_MAX_CHARS);
  const repliedImages = storedInboundImages(
    parent.item.messageId,
    extractInboundImageKeys(parent.item.msgType, parent.item.content),
    "replied"
  );
  return {
    ...(line ? { replied_to: line } : {}),
    ...(repliedImages.length ? { repliedImages } : {}),
  };
}

type RawHistoryMessage = {
  messageId: string;
  deleted: boolean;
  msgType?: string;
  senderId?: string;
  senderType?: string;
  senderName?: string;
  content?: string;
  createTime?: string;
};

async function listRecentMessages(
  fetchImpl: typeof fetch,
  origin: string,
  token: string,
  chatId: string,
  timeoutMs: number
): Promise<{ ok: true; items: RawHistoryMessage[] } | { ok: false; error: GroupHistoryPublicError }> {
  const query = new URLSearchParams({
    container_id_type: "chat",
    container_id: chatId,
    sort_type: "ByCreateTimeDesc",
    page_size: String(GROUP_HISTORY_PAGE_SIZE),
  });
  const result = await historyGet(fetchImpl, origin, token, `/open-apis/im/v1/messages?${query.toString()}`, timeoutMs);
  if (!result.ok) return result;
  const data = (result.data ?? {}) as { items?: unknown };
  const items = Array.isArray(data.items) ? data.items.map(readHistoryMessage).filter((item): item is RawHistoryMessage => Boolean(item)) : [];
  // 官方按创建时间降序返回。上下文按时间正序交给例程，便于阅读。
  items.reverse();
  return { ok: true, items };
}

async function getMessage(
  fetchImpl: typeof fetch,
  origin: string,
  token: string,
  messageId: string,
  timeoutMs: number
): Promise<{ ok: true; item: RawHistoryMessage } | { ok: false; error: GroupHistoryPublicError; deleted?: boolean }> {
  const result = await historyGet(
    fetchImpl,
    origin,
    token,
    `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
    timeoutMs
  );
  if (!result.ok) return result;
  const data = (result.data ?? {}) as { items?: unknown };
  const raw = Array.isArray(data.items) ? data.items[0] : result.data;
  const item = readHistoryMessage(raw);
  if (!item) return { ok: false, error: "feishu_group_history_unavailable" };
  return { ok: true, item };
}

async function historyGet(
  fetchImpl: typeof fetch,
  origin: string,
  token: string,
  path: string,
  timeoutMs: number
): Promise<{ ok: true; data?: unknown } | { ok: false; error: GroupHistoryPublicError; deleted?: boolean }> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      `${origin}${path}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=utf-8",
        },
      },
      timeoutMs
    );
  } catch {
    return { ok: false, error: "feishu_group_history_unavailable" };
  }
  if (response.status === 401 || response.status === 403) return { ok: false, error: "feishu_group_history_permission" };
  if (response.status === 429) return { ok: false, error: "feishu_group_history_unavailable" };
  let payload: { code?: unknown; data?: unknown };
  try {
    payload = (await response.json()) as { code?: unknown; data?: unknown };
  } catch {
    return { ok: false, error: "feishu_group_history_unavailable" };
  }
  if (isPermissionCode(payload.code)) return { ok: false, error: "feishu_group_history_permission" };
  // 230110: the message was deleted and cannot be read. Callers that only need the body skip it.
  if (payload.code === 230110) return { ok: false, error: "feishu_group_history_unavailable", deleted: true };
  if (payload.code !== 0) return { ok: false, error: "feishu_group_history_unavailable" };
  return { ok: true, data: payload.data };
}

function readHistoryMessage(value: unknown): RawHistoryMessage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as {
    message_id?: unknown;
    deleted?: unknown;
    msg_type?: unknown;
    create_time?: unknown;
    sender?: unknown;
    body?: unknown;
  };
  if (typeof row.message_id !== "string" || !MESSAGE_ID_RE.test(row.message_id)) return undefined;
  const sender = (row.sender && typeof row.sender === "object" ? row.sender : {}) as {
    id?: unknown;
    sender_type?: unknown;
    name?: unknown;
    sender_name?: unknown;
  };
  const body = (row.body && typeof row.body === "object" ? row.body : {}) as { content?: unknown };
  return {
    messageId: row.message_id,
    deleted: row.deleted === true,
    msgType: typeof row.msg_type === "string" ? row.msg_type : undefined,
    senderId: typeof sender.id === "string" ? sender.id : undefined,
    senderType: typeof sender.sender_type === "string" ? sender.sender_type : undefined,
    senderName: optionalDisplayName(
      typeof sender.name === "string" ? sender.name : typeof sender.sender_name === "string" ? sender.sender_name : undefined
    ),
    content: typeof body.content === "string" ? body.content : undefined,
    createTime: typeof row.create_time === "string" || typeof row.create_time === "number" ? String(row.create_time) : undefined,
  };
}

function toContextLine(
  item: RawHistoryMessage,
  parsed: ParsedFeishuMessage,
  botOpenId: string | undefined,
  maxChars: number
): GroupContextLine | undefined {
  const text = excerptContent(item.msgType, item.content, maxChars);
  if (!text) return undefined;
  return { speaker: speakerLabel(item, parsed, botOpenId), text };
}

function speakerLabel(item: RawHistoryMessage, parsed: ParsedFeishuMessage, botOpenId?: string): string {
  if (item.senderName) return item.senderName;
  if (item.senderType === "app" || (botOpenId && item.senderId === botOpenId)) return "机器人";
  if (item.senderId && item.senderId === parsed.senderOpenId) return "发送人";
  if (item.senderId) return `群成员·${shortRoleTag(item.senderId)}`;
  return "群成员";
}

function optionalDisplayName(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.normalize("NFC").trim().replace(/\s+/g, " ");
  if (!trimmed || RAW_ID_RE.test(trimmed)) return undefined;
  return trimmed.slice(0, 64);
}

function excerptContent(msgType: string | undefined, content: string | undefined, maxChars: number): string | undefined {
  if (!msgType || msgType === "text") return excerptPlainText(content, maxChars);
  const extracted = extractTypedBody(msgType, content);
  if (extracted) return clip(redactRawIds(extracted), maxChars);
  return clip(typePlaceholder(msgType), maxChars);
}

function excerptPlainText(content: string | undefined, maxChars: number): string | undefined {
  if (!content) return undefined;
  let text = "";
  try {
    const parsed = JSON.parse(content) as { text?: unknown };
    if (typeof parsed.text === "string") text = parsed.text;
  } catch {
    text = content;
  }
  text = text.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return clip(redactRawIds(text), maxChars);
}

const OPAQUE_MSG_TYPES = new Set(["image", "sticker", "audio", "media", "file", "folder", "share_chat", "share_user", "merge_forward"]);

const SKIP_CONTENT_KEYS = new Set([
  "user_id",
  "open_id",
  "union_id",
  "chat_id",
  "message_id",
  "root_id",
  "parent_id",
  "image_key",
  "file_key",
  "img_key",
  "href",
  "url",
  "pc_url",
  "ios_url",
  "android_url",
  "default_url",
  "token",
  "tenant_key",
  "app_id",
  "id",
  "sender_id",
  "task_id",
  "template_id",
  "action",
  "value",
  "behaviors",
  "callback",
  "form_value",
  "initial_date",
  "start_time",
  "end_time",
  "due_time",
  "create_time",
  "update_time",
  "longitude",
  "latitude",
  "duration",
  "schema",
  "type",
  "size",
  "width",
  "margin",
  "padding",
  "text_align",
  "text_size",
  "color",
  "style",
  "language",
  "emoji_type",
  "tag",
  "un_escape",
  "is_short",
  "config",
  "icon",
  "ud_icon",
  "content_v2",
]);

const TEXT_CONTENT_KEYS = new Set(["text", "content", "title", "summary", "topic", "name", "placeholder", "label"]);

/**
 * 入站要交给例程的可读文字。图片和文字在同一条时，事件的 message_type 是 post，不是 text。
 * 单独一张图片是 image。抽取与群历史相同：正文保留，图片写成「[图片]」，不带 image_key。
 */
export function readableInboundText(msgType: string, content: string | undefined): string | undefined {
  if (msgType === "image") return "[图片]";
  if (msgType !== "post") return undefined;
  return extractTypedBody("post", content);
}

/**
 * 飞书获取富文本时，md 标签只留在 content_v2；content 会把 Markdown 改写成 text 等标签。
 * 优先用 content_v2 里的原文，抽不出可读文字再退回 content。标签去掉，话语顺序保留。
 */
function extractTypedBody(msgType: string, content: string | undefined): string | undefined {
  if (!content || OPAQUE_MSG_TYPES.has(msgType)) return undefined;
  const parsed = parseContentJson(content);
  if (parsed === undefined) {
    const loose = cleanText(content);
    if (!loose || loose.startsWith("{") || loose.startsWith("[")) return undefined;
    return plainFromMarkdown(loose);
  }
  if (msgType === "post") return extractPost(parsed);
  if (msgType === "interactive") return extractInteractive(parsed) ?? extractPost(parsed);
  if (msgType === "system" && isRecord(parsed)) return extractSystem(parsed);
  if (msgType === "todo" && isRecord(parsed)) return extractPost(parsed.summary) ?? joinParts(collectReadable(parsed.summary));
  return extractPost(parsed) ?? extractInteractive(parsed) ?? joinParts(collectReadable(parsed));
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

function extractPost(value: unknown): string | undefined {
  const body = unwrapLocale(value);
  if (!body) return undefined;
  const title = typeof body.title === "string" ? cleanText(body.title) : undefined;
  const fromV2 = renderBlocks(body.content_v2);
  const fromContent = renderBlocks(body.content);
  const bodyText = hasProse(fromV2) ? fromV2 : fromContent || fromV2;
  const elements = !bodyText && Array.isArray(body.elements) ? joinParts(collectBlocks(body.elements)) : undefined;
  const structured = joinParts([title, bodyText, elements]);
  if (structured) return structured;
  return joinParts(collectReadable(body));
}

function extractInteractive(value: unknown): string | undefined {
  const row = unwrapLocale(value);
  if (!row) return undefined;
  const title = readableCardTitle(row);
  const fromElements = Array.isArray(row.elements) ? joinParts(collectBlocks(row.elements)) : undefined;
  const fromBody = isRecord(row.body) ? joinParts(collectReadable(row.body)) : undefined;
  const fromV2 = renderBlocks(row.content_v2);
  const fromContent = renderBlocks(row.content);
  const fromPost = hasProse(fromV2) ? fromV2 : fromContent || fromV2;
  const fromI18n = i18nElementsText(row);
  const body = hasProse(fromElements)
    ? fromElements
    : hasProse(fromBody)
      ? fromBody
      : hasProse(fromPost)
        ? fromPost
        : fromElements || fromBody || fromPost || fromI18n;
  if (!title && !body) return undefined;
  return joinParts([title, body]);
}

function extractSystem(row: Record<string, unknown>): string | undefined {
  if (typeof row.template !== "string") return joinParts(collectReadable(row));
  const filled = row.template.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, key: string) => formatSystemValue(row[key]));
  return cleanText(filled);
}

function formatSystemValue(value: unknown): string {
  if (typeof value === "string") return looksLikeRawId(value) ? "" : value;
  if (Array.isArray(value)) return value.map((item) => formatSystemValue(item)).filter(Boolean).join("、");
  if (!isRecord(value)) return "";
  const i18n = value.i18n_text;
  if (isRecord(i18n) && typeof i18n.zh_cn === "string") return i18n.zh_cn;
  if (typeof value.text === "string") return value.text;
  return "";
}

function readableCardTitle(row: Record<string, unknown>): string | undefined {
  if (typeof row.title === "string") return cleanText(row.title);
  if (isRecord(row.title)) return joinParts(collectReadable(row.title));
  if (isRecord(row.header)) return joinParts(collectReadable(row.header));
  return undefined;
}

function i18nElementsText(row: Record<string, unknown>): string | undefined {
  const bucket = row.i18n_elements ?? row.i18n_body;
  if (!isRecord(bucket)) return undefined;
  const zh = bucket.zh_cn ?? bucket.zh_CN;
  if (Array.isArray(zh)) return joinParts(collectBlocks(zh));
  if (isRecord(zh)) return joinParts(collectReadable(zh));
  return undefined;
}

function renderBlocks(value: unknown): string | undefined {
  if (typeof value === "string") return plainFromMarkdown(value);
  if (!Array.isArray(value)) return undefined;
  return joinParts(collectBlocks(value));
}

function collectBlocks(blocks: unknown[]): string[] {
  const lines: string[] = [];
  for (const block of blocks) {
    if (Array.isArray(block)) {
      // 同一段里的文字、链接和 @ 之间留空格，避免「@名字正文」粘在一起。
      const line = block
        .map((node) => joinParts(collectReadable(node)) ?? "")
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (line) lines.push(line);
      continue;
    }
    const piece = joinParts(collectReadable(block));
    if (piece) lines.push(piece);
  }
  return lines;
}

function collectReadable(value: unknown, depth = 0): string[] {
  if (depth > 12 || value == null) return [];
  if (typeof value === "string") return keepLooseString(value) ? [value.trim()] : [];
  if (Array.isArray(value)) {
    return value.flatMap((item) => (typeof item === "string" ? (keepLooseString(item) ? [item.trim()] : []) : collectReadable(item, depth + 1)));
  }
  if (!isRecord(value)) return [];
  const tag = typeof value.tag === "string" ? value.tag : "";
  if (tag === "img" || tag === "image") return ["[图片]"];
  if (tag === "media") return ["[媒体]"];
  if (tag === "emotion" || tag === "hr") return [];
  if (tag === "at") {
    const name = typeof value.user_name === "string" ? value.user_name.trim() : "";
    return name && !looksLikeRawId(name) ? [`@${name}`] : [];
  }
  if (tag === "md" || tag === "markdown" || tag === "lark_md") {
    const plain = plainFromMarkdown(firstString(value.text, value.content));
    return plain ? [plain] : [];
  }
  if (tag === "a") {
    const label = cleanText(firstString(value.text, value.content));
    if (label) return [label];
    const href = typeof value.href === "string" ? value.href.trim() : "";
    return /^https?:\/\//i.test(href) && !looksLikeRawId(href) ? [href] : [];
  }
  if (tag === "text" || tag === "plain_text" || tag === "button" || tag === "code" || tag === "code_block") {
    const raw = cleanText(firstString(value.text, value.content));
    return raw ? [raw] : [];
  }
  if (tag === "note" && Array.isArray(value.elements)) return collectReadable(value.elements, depth + 1);

  const parts: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    if (SKIP_CONTENT_KEYS.has(key)) continue;
    if (key === "options" && Array.isArray(child)) {
      parts.push(...collectReadable(child, depth + 1));
      continue;
    }
    if (typeof child === "string" && TEXT_CONTENT_KEYS.has(key)) {
      const text = tag === "markdown" || tag === "lark_md" || tag === "md" ? plainFromMarkdown(child) : cleanText(child);
      if (text) parts.push(text);
      continue;
    }
    parts.push(...collectReadable(child, depth + 1));
  }
  return parts;
}

function plainFromMarkdown(source: string): string {
  let text = source.replace(/\r\n/g, "\n");
  text = text.replace(/<at\b[^>]*\/>/gi, "");
  text = text.replace(/<at\b[^>]*>([\s\S]*?)<\/at>/gi, (_match, inner: string) => {
    const name = String(inner).replace(/<[^>]+>/g, "").trim();
    if (!name || looksLikeRawId(name)) return "";
    return `@${name}`;
  });
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_match, alt: string) => {
    const caption = alt.trim();
    if (!caption || caption.toLowerCase() === "img" || looksLikeRawId(caption) || /^img_/i.test(caption)) return "[图片]";
    return caption;
  });
  text = text.replace(/\[([^\]]*)\]\(([^)]*)\)/g, (_match, label: string, href: string) => {
    const visible = label.trim();
    if (visible && !looksLikeRawId(visible)) return visible;
    const target = href.trim();
    if (/^https?:\/\//i.test(target) && !looksLikeRawId(target)) return target;
    return "";
  });
  text = text.replace(/<[^>\n]+>/g, "");
  text = text.replace(/```[^\n]*\n?/g, "");
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "");
  text = text.replace(/^[ \t]{0,3}>[ \t]?/gm, "");
  text = text.replace(/^[ \t]{0,3}(?:[-*+]|\d+\.)[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "");
  text = text.replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, "");
  text = text.replace(/\|/g, " ");
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
  text = text.replace(/__([^_]+)__/g, "$1");
  text = text.replace(/~~([^~]+)~~/g, "$1");
  text = text.replace(/`([^`]+)`/g, "$1");
  text = text.replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, "$1$2");
  text = text.replace(/\*\*|~~/g, "");
  return text.replace(/\s+/g, " ").trim();
}

function unwrapLocale(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of ["zh_cn", "zh_CN", "en_us", "en_US", "ja_jp", "ja_JP"]) {
    const locale = value[key];
    if (!isRecord(locale)) continue;
    if (
      Array.isArray(locale.content) ||
      Array.isArray(locale.content_v2) ||
      typeof locale.content_v2 === "string" ||
      typeof locale.title === "string" ||
      Array.isArray(locale.elements) ||
      isRecord(locale.header) ||
      isRecord(locale.body)
    ) {
      return locale;
    }
  }
  return value;
}

function hasProse(value: string | undefined): boolean {
  if (!value) return false;
  return value.replace(/\[(?:图片|媒体|表情|文件)\]/g, "").trim().length > 0;
}

function joinParts(parts: Array<string | undefined>): string | undefined {
  const text = parts
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return text || undefined;
}

function cleanText(value: string): string | undefined {
  const text = value.replace(/\s+/g, " ").trim();
  if (!text || looksLikeRawId(text)) return undefined;
  return text;
}

function keepLooseString(value: string): boolean {
  return Boolean(cleanText(value));
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function looksLikeRawId(value: string): boolean {
  const trimmed = value.trim();
  return RAW_ID_RE.test(trimmed) || /^@_user_\d+$/i.test(trimmed) || /^img_[A-Za-z0-9_-]{4,}$/i.test(trimmed) || /^file_[A-Za-z0-9_-]{4,}$/i.test(trimmed);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function typePlaceholder(msgType: string): string {
  switch (msgType) {
    case "image":
    case "sticker":
      return "[图片]";
    case "audio":
    case "media":
      return "[媒体]";
    case "file":
      return "[文件]";
    case "post":
    case "interactive":
    case "share_chat":
    case "share_user":
      return "[富文本]";
    case "merge_forward":
      return "[合并转发]";
    default:
      return "[其他消息]";
  }
}

function boundRecentLines(lines: GroupContextLine[]): GroupContextLine[] {
  const kept: GroupContextLine[] = [];
  let chars = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    const size = line.speaker.length + line.text.length;
    if (kept.length > 0 && chars + size > GROUP_RECENT_MAX_CHARS) break;
    kept.push(line);
    chars += size;
  }
  kept.reverse();
  return kept;
}

function clip(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

function redactRawIds(value: string): string {
  return value.replace(/\b(?:ou_|oc_|om_|on_|cli_|ud_)[A-Za-z0-9_-]{3,}\b/gi, "[id]");
}

function shortRoleTag(id: string): string {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(4);
}

function isPermissionCode(code: unknown): boolean {
  return code === 99991663 || code === 99991672 || code === 40004 || code === 40014;
}
