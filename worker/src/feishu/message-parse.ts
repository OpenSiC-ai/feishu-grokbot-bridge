import type { ParsedFeishuMessage } from "../types";
import { extractInboundImageKeys } from "./inbound-images";
import { readableInboundText } from "./group-history";

type Mention = { key?: string; name?: string; id?: { open_id?: string } };

type MessageEventShape = {
  message?: {
    message_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
    root_id?: string;
    parent_id?: string;
    thread_id?: string;
    mentions?: Mention[];
    chat_name?: string;
    name?: string;
  };
  sender?: {
    sender_id?: { open_id?: string };
    tenant_key?: string;
    name?: string;
  };
};

export type ParseSkipReason = "group_not_mentioned" | "missing_fields" | "unsupported_message_type";

export type ParseResult =
  | { ok: true; message: ParsedFeishuMessage }
  | { ok: false; reason: ParseSkipReason };

export function messageMentionsBot(data: unknown, botOpenId: string): boolean {
  const mentions = (data as MessageEventShape).message?.mentions;
  if (!botOpenId || !mentions?.length) return false;
  return mentions.some((mention) => mention.id?.open_id === botOpenId);
}

/**
 * Group traffic is accepted only when mentions[].id.open_id equals the configured bot.
 * Messages that are not explicit p2p are treated as group (fail closed).
 * text stays the raw text field. post (image and words in one message) and a lone image
 * use the same rich-text extract as group history. Other types stay unsupported.
 */
export function parseImMessageReceiveV1(data: unknown, botOpenId: string): ParseResult {
  const event = data as MessageEventShape;
  const message = event.message;
  const senderOpenId = event.sender?.sender_id?.open_id;
  if (!message?.message_id || !message.chat_id || !senderOpenId) {
    return { ok: false, reason: "missing_fields" };
  }

  const chatKind = message.chat_type === "p2p" ? "p2p" : "group";
  const mentionedBot = messageMentionsBot(data, botOpenId);
  if (chatKind === "group" && !mentionedBot) {
    return { ok: false, reason: "group_not_mentioned" };
  }
  const read = readInboundText(message);
  if (!read.ok) return read;
  const inboundImageKeys = extractInboundImageKeys(message.message_type, message.content);

  return {
    ok: true,
    message: {
      messageId: message.message_id,
      chatId: message.chat_id,
      chatKind,
      senderOpenId,
      tenantKey: event.sender?.tenant_key,
      text: read.text,
      mentionedBot,
      rootId: message.root_id || undefined,
      parentId: message.parent_id || undefined,
      threadId: message.thread_id || undefined,
      senderName: optionalDisplayName(event.sender?.name),
      chatName: optionalDisplayName(message.chat_name ?? message.name),
      ...(inboundImageKeys.length ? { inboundImageKeys } : {}),
    },
  };
}

function readInboundText(
  message: NonNullable<MessageEventShape["message"]>
): { ok: true; text: string } | { ok: false; reason: "unsupported_message_type" } {
  if (message.message_type === "text") {
    return { ok: true, text: readTextContent(message.content) };
  }
  if (message.message_type === "post") {
    const content = contentWithMentionNames(message.content, message.mentions);
    const extracted = readableInboundText("post", content);
    return { ok: true, text: applyMentionPlaceholders(extracted ?? "", message.mentions) };
  }
  if (message.message_type === "image") {
    return { ok: true, text: readableInboundText("image", message.content) ?? "[图片]" };
  }
  return { ok: false, reason: "unsupported_message_type" };
}

function readTextContent(content: string | undefined): string {
  if (!content) return "";
  try {
    const parsed = JSON.parse(content) as { text?: string };
    return parsed.text?.trim() ?? "";
  } catch {
    return "";
  }
}

/**
 * 富文本里的 @ 用 @_user_N 占位，姓名在 mentions。user_name 为空时补上，抽取才能写出 @姓名。
 */
function contentWithMentionNames(content: string | undefined, mentions: Mention[] | undefined): string | undefined {
  if (!content || !mentions?.length) return content;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    return content;
  }
  fillMentionNames(parsed, mentions, 0);
  try {
    return JSON.stringify(parsed);
  } catch {
    return content;
  }
}

function fillMentionNames(value: unknown, mentions: Mention[], depth: number): void {
  if (depth > 12 || value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) fillMentionNames(item, mentions, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  if (value.tag === "at") {
    const userId = typeof value.user_id === "string" ? value.user_id.trim() : "";
    const current = typeof value.user_name === "string" ? value.user_name.trim() : "";
    if (userId && !current) {
      const name = mentionNameFor(mentions, userId);
      if (name) value.user_name = name;
    }
  }
  for (const child of Object.values(value)) fillMentionNames(child, mentions, depth + 1);
}

function applyMentionPlaceholders(text: string, mentions: Mention[] | undefined): string {
  if (!mentions?.length || !text.includes("@_user_")) return text;
  let next = text;
  for (const mention of mentions) {
    const key = mention.key?.trim() ?? "";
    if (!/^@_user_\d+$/.test(key)) continue;
    const name = usableMentionName(mention.name);
    if (!name) continue;
    next = next.split(key).join(`@${name}`);
  }
  return next;
}

function mentionNameFor(mentions: Mention[], userId: string): string | undefined {
  for (const mention of mentions) {
    const key = mention.key?.trim();
    const openId = mention.id?.open_id?.trim();
    if (userId !== key && userId !== openId) continue;
    return usableMentionName(mention.name);
  }
  return undefined;
}

function usableMentionName(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.normalize("NFC").trim().replace(/\s+/g, " ");
  if (!trimmed || trimmed.length > 64) return undefined;
  if (/^(ou_|oc_|om_|on_|cli_|ud_)[A-Za-z0-9_-]{3,}$/i.test(trimmed)) return undefined;
  if (/^@_user_\d+$/i.test(trimmed)) return undefined;
  return trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optionalDisplayName(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.normalize("NFC").trim().replace(/\s+/g, " ");
  if (!trimmed) return undefined;
  if (/^(ou_|oc_|om_|on_|cli_|ud_)[A-Za-z0-9_-]{3,}$/i.test(trimmed)) return undefined;
  return trimmed;
}
