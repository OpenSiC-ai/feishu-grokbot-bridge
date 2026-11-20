export type ChatKind = "p2p" | "group";

export type RelayContext = {
  capabilityToken: string;
  bindingId: string;
  feishuAppId: string;
  grokBotId?: string;
  chatId: string;
  chatKind: ChatKind;
  messageId: string;
  rootId?: string;
  parentId?: string;
  senderOpenId: string;
  tenantKey?: string;
  /** Plain text extracted for the model; no attachments in v0.1. */
  userText: string;
  createdAtMs: number;
  expiresAtMs: number;
  /** @mention bot in group when required */
  mentionedBot: boolean;
  /** Set after one successful outbound reply for this capability (at-most-once per wake). */
  replyCompleted?: boolean;
};

export type GrokWebhookDispatchBody = {
  relay_version: "0.1";
  event: "feishu.message";
  binding_id: string;
  grok_bot_id?: string;
  feishu: {
    app_id: string;
    chat_id: string;
    chat_kind: ChatKind;
    message_id: string;
    sender_open_id: string;
    tenant_key?: string;
    mentioned_bot: boolean;
  };
  message: {
    text: string;
    /** Recent turns for this chat+sender+thread scope (relay-local; not durable across restart). */
    prior_turns?: string[];
  };
  /** Server-issued opaque capability for MCP reply tool only — not caller identity proof. */
  relay_capability: string;
  correlation_id: string;
};

export type DispatchRecord = {
  idempotencyKey: string;
  status: "accepted" | "duplicate" | "failed";
  httpStatus?: number;
  atMs: number;
};

export type OutboundSendRecord = {
  idempotencyKey: string;
  capabilityToken: string;
  status: "pending" | "sent" | "duplicate" | "dry_run" | "failed";
  atMs: number;
};