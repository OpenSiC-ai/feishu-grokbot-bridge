export type ChatKind = "p2p" | "group";

export type RelayContext = {
  capabilityToken: string;
  correlationId?: string;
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
  userText: string;
  createdAtMs: number;
  expiresAtMs: number;
  mentionedBot: boolean;
  replyCompleted?: boolean;
  /**
   * open: this wake can still be answered.
   * silent: the bot called feishu_skip_reply. Thinking emoji removed, no chat message.
   * replied: feishu_send_reply finished a send.
   */
  turnOutcome?: "open" | "silent" | "replied";
  /**
   * none: no status quote-reply yet.
   * claiming: a sweep or wake path owns the send.
   * timeout: the slow-reply sentence was sent. Does not consume the formal reply.
   * wake: the missed-wake sentence was sent.
   */
  statusNotice?: "none" | "claiming" | "timeout" | "wake";
  noticeClaimMs?: number;
  /** Feishu reaction_id for the receipt emoji on the inbound message. */
  reactionId?: string;
  /** Inbound message the reaction was added to. */
  reactionMessageId?: string;
  /**
   * none: not attempted. pending: add in flight. added: reaction_id stored.
   * failed: add did not stick. uncertain: add may have landed without an id.
   * cleared: reaction removed after the reply finished, was skipped, or a status note was sent.
   */
  reactionState?: "none" | "pending" | "added" | "failed" | "uncertain" | "cleared";
  /** Short public reason. Never a token. */
  reactionError?: string;
  /**
   * chat: a Feishu IM wake. Omitted on rows written before task routing.
   * task: reply posts a task comment. chat_kind is stored as "task" and chat_id is task:<guid>.
   */
  relayKind?: "chat" | "task" | "tasklist";
  /** Present when relayKind is task. Not an open_id. */
  taskGuid?: string;
  /** HTTPS Feishu or Lark task link, when the task payload included one. */
  taskUrl?: string;
  /**
   * Image refs for this wake. Stored on the capability row only.
   * Never copied into the Grok dispatch JSON or an MCP argument/result field.
   */
  inboundImages?: StoredInboundImage[];
};

/** One fetchable image on this wake. `messageId` and `imageKey` stay inside the relay. */
export type StoredInboundImage = {
  messageId: string;
  imageKey: string;
  source: "inbound" | "replied";
};

/**
 * Binding request carried on a Feishu wake when nobody owns the binding yet.
 * `code` is omitted once this open challenge has already been shown.
 */
export type OwnerBindDispatch = {
  show_code: boolean;
  already_notified: boolean;
  expires_in_sec: number;
  instruction: string;
  code?: string;
};

/**
 * Who sent this Feishu inbound. The relay fills every field.
 * The bot reads this object and does not compare Feishu ids or query the store.
 */
export type FromWhom = {
  /** Sender open_id under this Feishu app. Same id kind as binding_owner. Not user_id. */
  open_id: string;
  /** Contact display name. Omitted when unknown. Never an open_id or a truncation of one. */
  name?: string;
  /**
   * True only when this binding already has an owner and the sender open_id is that owner.
   * False when nobody is bound yet, or the sender is someone else. Chat still proceeds.
   */
  is_owner: boolean;
};

export type GrokTaskDispatchBody = {
  relay_capability: string;
  correlation_id: string;
  relay_version: "0.1";
  event: "feishu.task";
  skip_if_no_reply: string;
  binding_id: string;
  grok_bot_id?: string;
  from_whom: FromWhom;
  owner_bind?: OwnerBindDispatch;
  feishu: {
    app_id: string;
    tenant_key?: string;
    task_guid: string;
    task_event_types: string[];
    task_summary?: string;
    task_url?: string;
  };
  message: {
    text: string;
  };
};

export type GrokTasklistPatrolChange = {
  task_guid: string;
  summary: string;
  change_types: string[];
  due?: string;
  url?: string;
};

export type GrokTasklistPatrolDispatchBody = {
  relay_capability: string;
  correlation_id: string;
  relay_version: "0.1";
  event: "feishu.tasklist_patrol";
  skip_if_no_reply: string;
  binding_id: string;
  grok_bot_id?: string;
  feishu: {
    app_id: string;
  };
  tasklists: Array<{
    tasklist_guid: string;
    name: string;
    url?: string;
    changes: GrokTasklistPatrolChange[];
  }>;
  message: {
    text: string;
  };
};

export type GrokWebhookDispatchBody = {
  relay_capability: string;
  correlation_id: string;
  relay_version: "0.1";
  event: "feishu.message";
  /**
   * Fixed hint after the gate fields and before message.
   * Asks the routine to call feishu_skip_reply instead of staying silent.
   * Dispatch prompt only; it does not clear the thinking reaction by itself.
   */
  skip_if_no_reply: string;
  binding_id: string;
  grok_bot_id?: string;
  /** Speaker identity. Replaces a top-level from_owner boolean. */
  from_whom: FromWhom;
  /**
   * Present only when this binding has no owner yet.
   * `code` is included on the one wake that should show it to the Grok Bot user.
   * Later wakes for the same open code set `already_notified` and omit `code`.
   * Never copy `code` into a Feishu message. The relay also strips it on the way out.
   */
  owner_bind?: OwnerBindDispatch;
  feishu: {
    app_id: string;
    chat_id: string;
    chat_kind: ChatKind;
    /**
     * Current group display name. Present on group inbound when the relay could read it.
     * Never a chat_id. Omitted for p2p and when the name lookup fails.
     */
    chat_name?: string;
    message_id: string;
    sender_open_id: string;
    tenant_key?: string;
    mentioned_bot: boolean;
  };
  message: {
    text: string;
    /** Short extract of turns dropped by the history budget. Absent when nothing was dropped. */
    earlier_summary?: string;
    prior_turns?: string[];
    /** Temporary group context for this @ mention only. Not prior_turns and not stored. */
    group_recent?: Array<{ speaker: string; text: string }>;
    /**
     * The message this inbound was quoting, when parent_id was present.
     * Group @ and p2p quote-reply. Not prior_turns and not stored.
     */
    replied_to?: { speaker: string; text: string };
    /** Redacted reason when group history could not be loaded. Ingress still proceeds. */
    group_history_error?: "feishu_group_history_permission" | "feishu_group_history_unavailable";
    /**
     * How many inbound (and quoted) images this wake can fetch.
     * Present only when at least one image ref was stored. Never an image_key.
     */
    image_count?: number;
    /**
     * Tells the routine to call feishu_get_inbound_image.
     * Present only together with image_count. Not copied into message.text.
     */
    see_images?: string;
  };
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
  status: "pending" | "sent" | "duplicate" | "dry_run" | "failed" | "unknown";
  atMs: number;
};

export type ParsedFeishuMessage = {
  messageId: string;
  chatId: string;
  chatKind: ChatKind;
  senderOpenId: string;
  text: string;
  mentionedBot: boolean;
  rootId?: string;
  parentId?: string;
  /** Topic/thread id when the inbound event includes one. v1 list still uses the chat container. */
  threadId?: string;
  tenantKey?: string;
  /** Present only when the inbound event includes a display name. Never an ID. */
  senderName?: string;
  /** Present only when the inbound event includes a group display name. Never an ID. */
  chatName?: string;
  /** Image keys from this inbound image or post. Never dispatched. */
  inboundImageKeys?: string[];
};