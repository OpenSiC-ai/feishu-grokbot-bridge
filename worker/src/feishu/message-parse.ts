import type { ParsedFeishuMessage } from "../types";

type Mention = { id?: { open_id?: string } };

type MessageEventShape = {
  message?: {
    message_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
    root_id?: string;
    parent_id?: string;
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
  if (message.message_type !== "text") {
    return { ok: false, reason: "unsupported_message_type" };
  }

  let text = "";
  if (message.content) {
    try {
      const parsed = JSON.parse(message.content) as { text?: string };
      text = parsed.text?.trim() ?? "";
    } catch {
      text = "";
    }
  }

  return {
    ok: true,
    message: {
      messageId: message.message_id,
      chatId: message.chat_id,
      chatKind,
      senderOpenId,
      tenantKey: event.sender?.tenant_key,
      text,
      mentionedBot,
      rootId: message.root_id || undefined,
      parentId: message.parent_id || undefined,
      threadId: message.thread_id || undefined,
      senderName: optionalDisplayName(event.sender?.name),
      chatName: optionalDisplayName(message.chat_name ?? message.name),
    },
  };
}

function optionalDisplayName(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.normalize("NFC").trim().replace(/\s+/g, " ");
  if (!trimmed) return undefined;
  if (/^(ou_|oc_|om_|on_|cli_|ud_)[A-Za-z0-9_-]{3,}$/i.test(trimmed)) return undefined;
  return trimmed;
}
