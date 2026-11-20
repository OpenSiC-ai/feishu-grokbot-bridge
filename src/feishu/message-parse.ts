import type { ChatKind } from "../types.js";

export type ParsedFeishuMessage = {
  messageId: string;
  chatId: string;
  chatKind: ChatKind;
  senderOpenId: string;
  tenantKey?: string;
  text: string;
  mentionedBot: boolean;
  rootId?: string;
  parentId?: string;
};

type MessageEventShape = {
  message?: {
    message_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
    root_id?: string;
    parent_id?: string;
    mentions?: Array<{ id?: { open_id?: string }; name?: string; key?: string }>;
  };
  sender?: {
    sender_id?: { open_id?: string; user_id?: string; union_id?: string };
    tenant_key?: string;
  };
};

export function parseImMessageReceiveV1(data: unknown): ParsedFeishuMessage | null {
  const d = data as MessageEventShape;
  const message = d.message;
  const senderOpenId = d.sender?.sender_id?.open_id;
  if (!message?.message_id || !message.chat_id || !senderOpenId) return null;

  const chatKind: ChatKind = message.chat_type === "p2p" ? "p2p" : "group";
  let text = "";
  if (message.message_type === "text" && message.content) {
    try {
      const parsed = JSON.parse(message.content) as { text?: string };
      text = parsed.text?.trim() ?? "";
    } catch {
      text = "";
    }
  }

  const mentionedBot = Boolean(message.mentions?.length);
  if (chatKind === "group" && !mentionedBot) {
    return null;
  }

  return {
    messageId: message.message_id,
    chatId: message.chat_id,
    chatKind,
    senderOpenId,
    tenantKey: d.sender?.tenant_key,
    text,
    mentionedBot,
    rootId: message.root_id || undefined,
    parentId: message.parent_id || undefined,
  };
}