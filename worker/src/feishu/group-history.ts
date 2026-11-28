import type { BindingConfig } from "../config";
import type { ParsedFeishuMessage } from "../types";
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
    }
  }

  return result;
}

export type DirectReplyContext = {
  replied_to?: GroupContextLine;
  error?: GroupHistoryPublicError;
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
  return line ? { replied_to: line } : {};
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
  if (msgType && msgType !== "text") return clip(typePlaceholder(msgType), maxChars);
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
