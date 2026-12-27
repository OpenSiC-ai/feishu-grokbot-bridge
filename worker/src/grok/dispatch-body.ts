import { inboundImageHint } from "../feishu/inbound-images";
import type {
  ChatKind,
  FromWhom,
  GrokTaskDispatchBody,
  GrokTasklistPatrolDispatchBody,
  GrokWebhookDispatchBody,
  OwnerBindDispatch,
} from "../types";

/**
 * Recent turns stay verbatim. Older turns are not sent in full.
 * Count and character budgets apply only to the verbatim tail.
 * The dropped head is compressed into message.earlier_summary, which is capped separately
 * and serialized after the gate fields.
 */
export const PRIOR_TURNS_MAX_COUNT = 12;
export const PRIOR_TURNS_MAX_CHARS = 6_000;
export const PRIOR_SUMMARY_MAX_CHARS = 400;
/** Fixed dispatch hint. Not copied into message.text, and not a protocol guarantee. */
export const SKIP_IF_NO_REPLY =
  "若本轮不在飞书回答，必须调用 feishu_skip_reply，只传 relay_capability，不要只保持沉默。";
/** Task wakes have no thinking reaction. Skipping only consumes the capability. */
export const SKIP_IF_NO_TASK_REPLY =
  "若本轮不评论这条飞书任务，必须调用 feishu_skip_reply，只传 relay_capability，不要只保持沉默。";
/** Patrol digests name task_guid values. Reply on the capability would not land on one task. */
export const SKIP_IF_NO_TASKLIST_REPLY =
  "这是任务清单巡检差异，不是单条任务唤醒。若无需处理，必须调用 feishu_skip_reply，只传 relay_capability。若要评论或修改，对变化里的 task_guid 调用 feishu_task_comment 或 feishu_task_update，并带 mcp_bearer。不要用 feishu_send_reply。";
const SNIPPET_CHARS = 48;

export function boundDispatchHistory(turns: string[]): {
  prior_turns?: string[];
  earlier_summary?: string;
} {
  if (turns.length === 0) return {};
  const kept: string[] = [];
  let chars = 0;
  let taken = 0;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (taken >= PRIOR_TURNS_MAX_COUNT) break;
    const line = turns[index] ?? "";
    if (taken > 0 && chars + line.length > PRIOR_TURNS_MAX_CHARS) break;
    const piece = line.length > PRIOR_TURNS_MAX_CHARS ? `${line.slice(0, PRIOR_TURNS_MAX_CHARS)}…` : line;
    kept.push(piece);
    chars += piece.length;
    taken += 1;
  }
  kept.reverse();
  const dropped = turns.slice(0, turns.length - taken);
  const earlier = dropped.length > 0 ? summarizeDropped(dropped) : undefined;
  return {
    prior_turns: kept.length ? kept : undefined,
    earlier_summary: earlier,
  };
}

function summarizeDropped(dropped: string[]): string {
  const prefix = "更早对话摘要：";
  const parts: string[] = [];
  for (const line of dropped) {
    const split = line.indexOf(":");
    const role = split > 0 ? line.slice(0, split) : "turn";
    const text = (split > 0 ? line.slice(split + 1) : line).replace(/\s+/g, " ").trim();
    const snippet = `${role}:${text.slice(0, SNIPPET_CHARS)}`;
    const next = parts.length === 0 ? snippet : `${parts.join("；")}；${snippet}`;
    if (prefix.length + next.length > PRIOR_SUMMARY_MAX_CHARS) break;
    parts.push(snippet);
  }
  let summary = prefix + parts.join("；");
  if (parts.length < dropped.length) {
    const withMark = `${summary}…`;
    summary = withMark.length <= PRIOR_SUMMARY_MAX_CHARS ? withMark : `${summary.slice(0, PRIOR_SUMMARY_MAX_CHARS - 1)}…`;
  }
  return summary.slice(0, PRIOR_SUMMARY_MAX_CHARS);
}

export function buildGrokTaskDispatchBody(args: {
  capabilityToken: string;
  correlationId: string;
  bindingId: string;
  grokBotId?: string;
  fromWhom: { openId: string; name?: string; isOwner: boolean };
  ownerBind?: OwnerBindDispatch;
  feishuAppId: string;
  tenantKey?: string;
  taskGuid: string;
  taskEventTypes: string[];
  taskSummary?: string;
  taskUrl?: string;
  text: string;
}): GrokTaskDispatchBody {
  return {
    relay_capability: args.capabilityToken,
    correlation_id: args.correlationId,
    relay_version: "0.1",
    event: "feishu.task",
    skip_if_no_reply: SKIP_IF_NO_TASK_REPLY,
    binding_id: args.bindingId,
    grok_bot_id: args.grokBotId,
    from_whom: fromWhomPayload(args.fromWhom),
    ...(args.ownerBind ? { owner_bind: args.ownerBind } : {}),
    feishu: {
      app_id: args.feishuAppId,
      ...(args.tenantKey ? { tenant_key: args.tenantKey } : {}),
      task_guid: args.taskGuid,
      task_event_types: args.taskEventTypes,
      ...(args.taskSummary ? { task_summary: args.taskSummary } : {}),
      ...(args.taskUrl ? { task_url: args.taskUrl } : {}),
    },
    message: { text: args.text },
  };
}

export function buildGrokTasklistPatrolDispatchBody(args: {
  capabilityToken: string;
  correlationId: string;
  bindingId: string;
  grokBotId?: string;
  feishuAppId: string;
  tasklists: GrokTasklistPatrolDispatchBody["tasklists"];
  text: string;
}): GrokTasklistPatrolDispatchBody {
  return {
    relay_capability: args.capabilityToken,
    correlation_id: args.correlationId,
    relay_version: "0.1",
    event: "feishu.tasklist_patrol",
    skip_if_no_reply: SKIP_IF_NO_TASKLIST_REPLY,
    binding_id: args.bindingId,
    grok_bot_id: args.grokBotId,
    feishu: { app_id: args.feishuAppId },
    tasklists: args.tasklists,
    message: { text: args.text },
  };
}

function fromWhomPayload(value: { openId: string; name?: string; isOwner: boolean }): FromWhom {
  if (value.name) {
    return { open_id: value.openId, name: value.name, is_owner: value.isOwner };
  }
  return { open_id: value.openId, is_owner: value.isOwner };
}

export function buildGrokDispatchBody(args: {
  capabilityToken: string;
  correlationId: string;
  bindingId: string;
  grokBotId?: string;
  fromWhom: { openId: string; name?: string; isOwner: boolean };
  feishuAppId: string;
  chatId: string;
  chatKind: ChatKind;
  /** Group display name. Omitted when unknown. Never a raw id. */
  chatName?: string;
  messageId: string;
  senderOpenId: string;
  tenantKey?: string;
  mentionedBot: boolean;
  text: string;
  priorTurns: string[];
  groupRecent?: GrokWebhookDispatchBody["message"]["group_recent"];
  repliedTo?: GrokWebhookDispatchBody["message"]["replied_to"];
  groupHistoryError?: GrokWebhookDispatchBody["message"]["group_history_error"];
  ownerBind?: OwnerBindDispatch;
  imageCount?: number;
  includesRepliedImages?: boolean;
}): GrokWebhookDispatchBody {
  const history = boundDispatchHistory(args.priorTurns);
  const message: GrokWebhookDispatchBody["message"] = { text: args.text };
  if (history.earlier_summary) message.earlier_summary = history.earlier_summary;
  if (history.prior_turns) message.prior_turns = history.prior_turns;
  if (args.groupRecent?.length) message.group_recent = args.groupRecent;
  if (args.repliedTo) message.replied_to = args.repliedTo;
  if (args.groupHistoryError) message.group_history_error = args.groupHistoryError;
  if (args.imageCount && args.imageCount > 0) {
    message.image_count = args.imageCount;
    message.see_images = inboundImageHint(args.imageCount, Boolean(args.includesRepliedImages));
  }
  return {
    relay_capability: args.capabilityToken,
    correlation_id: args.correlationId,
    relay_version: "0.1",
    event: "feishu.message",
    skip_if_no_reply: SKIP_IF_NO_REPLY,
    binding_id: args.bindingId,
    grok_bot_id: args.grokBotId,
    from_whom: fromWhomPayload(args.fromWhom),
    ...(args.ownerBind ? { owner_bind: args.ownerBind } : {}),
    feishu: {
      app_id: args.feishuAppId,
      chat_id: args.chatId,
      chat_kind: args.chatKind,
      ...(args.chatName ? { chat_name: args.chatName } : {}),
      message_id: args.messageId,
      sender_open_id: args.senderOpenId,
      tenant_key: args.tenantKey,
      mentioned_bot: args.mentionedBot,
    },
    message,
  };
}
