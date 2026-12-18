import type { ChatKind, RelayContext } from "../types";
import { usableSpeakerName } from "./contact-lookup";
import {
  isTaskGuid,
  newestFirst,
  type FeishuTaskDetail,
  type TaskAttachment,
  type TaskComment,
  type TaskMember,
} from "./task-api";

export const TASK_UPDATE_EVENT = "task.task.update_user_access_v2";
export const TASK_CHAT_PREFIX = "task:";
const EVENT_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const EVENT_TYPE_RE = /^[a-z0-9_]{1,64}$/;
const TENANT_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OPEN_ID_RE = /^ou_[A-Za-z0-9]{4,64}$/;

const LIFECYCLE = new Set(["task_agent_start", "task_agent_stop"]);

const EVENT_LABELS: Record<string, string> = {
  task_create: "新建任务",
  task_deleted: "任务已删除",
  task_summary_update: "标题变更",
  task_desc_update: "描述变更",
  task_assignees_update: "负责人变更",
  task_followers_update: "关注人变更",
  task_completed_update: "完成状态变更",
  task_start_due_update: "起止时间变更",
  task_reminders_update: "提醒变更",
  task_comment_create: "新评论",
  task_comment_reply: "评论回复",
  task_comment_update: "评论更新",
  task_reminder_fire: "提醒触发",
};

export type TaskEventClass = {
  deleted: boolean;
  onlyLifecycle: boolean;
  commentEvents: string[];
  otherChanges: string[];
  shownTypes: string[];
};

export type ParsedTaskEvent =
  | {
      ok: true;
      eventId: string;
      taskGuid: string;
      eventTypes: string[];
      tenantKey?: string;
      classification: TaskEventClass;
    }
  | { ok: false; reason: "invalid_task_event"; eventId?: string };

export function parseTaskUpdateEvent(header: unknown, event: unknown): ParsedTaskEvent {
  const head = asRecord(header);
  const body = asRecord(event);
  const eventId = typeof head.event_id === "string" ? head.event_id.trim() : "";
  const safeEventId = EVENT_ID_RE.test(eventId) ? eventId : undefined;
  const taskGuid = typeof body.task_guid === "string" ? body.task_guid.trim() : "";
  const eventTypes = readEventTypes(body.event_types);
  if (!safeEventId || !isTaskGuid(taskGuid) || eventTypes.length === 0) {
    return { ok: false, reason: "invalid_task_event", eventId: safeEventId };
  }
  const tenantRaw = typeof head.tenant_key === "string" ? head.tenant_key.trim() : "";
  return {
    ok: true,
    eventId: safeEventId,
    taskGuid,
    eventTypes,
    tenantKey: TENANT_KEY_RE.test(tenantRaw) ? tenantRaw : undefined,
    classification: classifyTaskEventTypes(eventTypes),
  };
}

export function classifyTaskEventTypes(eventTypes: string[]): TaskEventClass {
  const deleted = eventTypes.includes("task_deleted");
  const shownTypes = eventTypes.filter((item) => !LIFECYCLE.has(item) && item !== "task_deleted");
  const commentEvents = shownTypes.filter((item) => item.startsWith("task_comment_"));
  const otherChanges = shownTypes.filter((item) => !item.startsWith("task_comment_"));
  return {
    deleted,
    onlyLifecycle: shownTypes.length === 0 && !deleted,
    commentEvents,
    otherChanges,
    shownTypes,
  };
}

export function taskCapabilityChatId(taskGuid: string): string {
  return `${TASK_CHAT_PREFIX}${taskGuid}`;
}

export function taskGuidFromCapabilityChatId(chatId: string): string | undefined {
  if (!chatId.startsWith(TASK_CHAT_PREFIX)) return undefined;
  const guid = chatId.slice(TASK_CHAT_PREFIX.length);
  return isTaskGuid(guid) ? guid : undefined;
}

export function isTaskCapability(ctx: Pick<RelayContext, "relayKind" | "taskGuid">): boolean {
  return ctx.relayKind === "task" && typeof ctx.taskGuid === "string" && isTaskGuid(ctx.taskGuid);
}

/** Map a stored capabilities row back onto a chat, task, or task-list patrol capability. No new columns. */
export function capabilityRouteFromStoredChat(
  storedKind: unknown,
  chatId: unknown,
  rootId: unknown
): { chatKind: ChatKind; relayKind: "chat" | "task" | "tasklist"; taskGuid?: string; taskUrl?: string } {
  if (storedKind === "task") {
    const id = typeof chatId === "string" ? chatId : "";
    const guid = taskGuidFromCapabilityChatId(id);
    const url = typeof rootId === "string" && rootId.startsWith("https://") ? rootId : undefined;
    return { chatKind: "p2p", relayKind: "task", taskGuid: guid, taskUrl: url };
  }
  if (storedKind === "tasklist") return { chatKind: "p2p", relayKind: "tasklist" };
  return { chatKind: storedKind === "p2p" ? "p2p" : "group", relayKind: "chat" };
}

export function appIsTaskMember(members: TaskMember[], appId: string, botOpenId: string): boolean {
  return members.some((member) => {
    if (member.role !== "assignee" && member.role !== "follower") return false;
    return member.id === appId || (Boolean(botOpenId) && member.id === botOpenId);
  });
}

export function commentIsFromApp(comment: TaskComment, appId: string, botOpenId: string): boolean {
  const id = comment.creator?.id ?? "";
  if (!id) return false;
  return id === appId || (Boolean(botOpenId) && id === botOpenId);
}

export function shouldIgnoreSelfEcho(args: {
  otherChanges: string[];
  commentEvents: string[];
  commentsOk: boolean;
  comments: TaskComment[];
  appId: string;
  botOpenId: string;
}): boolean {
  if (args.otherChanges.length > 0) return false;
  if (args.commentEvents.length === 0) return false;
  if (!args.commentsOk) return false;
  const latest = newestFirst(args.comments)[0];
  if (!latest) return false;
  return commentIsFromApp(latest, args.appId, args.botOpenId);
}

export function selectTaskActor(args: {
  task: FeishuTaskDetail;
  comments: TaskComment[] | undefined;
  commentEvent: boolean;
  appId: string;
  botOpenId: string;
}): { openId: string; name?: string } | undefined {
  if (args.commentEvent && args.comments) {
    const latestHuman = newestFirst(args.comments)
      .map((comment) => humanMember(comment.creator, args.appId, args.botOpenId))
      .find((member) => member);
    if (latestHuman) return latestHuman;
  }
  const creator = humanMember(args.task.creator, args.appId, args.botOpenId);
  if (creator) return creator;
  const assignee = args.task.members
    .filter((member) => member.role === "assignee")
    .map((member) => humanMember(member, args.appId, args.botOpenId))
    .find((member) => member);
  if (assignee) return assignee;
  return args.task.members
    .filter((member) => member.role === "follower")
    .map((member) => humanMember(member, args.appId, args.botOpenId))
    .find((member) => member);
}

export function buildTaskMessageText(args: {
  summary: string;
  description: string;
  completed: boolean;
  agentTaskStatus?: string;
  agentTaskProgress?: string;
  start?: string;
  due?: string;
  url?: string;
  eventTypes: string[];
  comments: TaskComment[];
  commentsOk: boolean;
  attachments: TaskAttachment[];
  attachmentsOk: boolean;
  appId: string;
  botOpenId: string;
}): string {
  const lines = [
    "飞书任务",
    `标题：${args.summary || "无"}`,
    `描述：${clip(args.description, 1_500) || "无"}`,
    `状态：${statusLine(args)}`,
    `开始：${args.start || "未设置"}`,
    `截止：${args.due || "未设置"}`,
  ];
  if (args.url) lines.push(`链接：${args.url}`);
  const changes = args.eventTypes.map((item) => {
    const label = EVENT_LABELS[item];
    return label ? `${label}（${item}）` : item;
  });
  lines.push(`变更：${changes.join("、") || "无"}`);
  lines.push(`最新评论：${commentBlock(args)}`);
  lines.push(`附件：${attachmentBlock(args.attachments, args.attachmentsOk)}`);
  return lines.join("\n");
}

export function commentSummaryLines(
  comments: TaskComment[],
  appId: string,
  botOpenId: string
): string[] {
  return newestFirst(comments)
    .slice(0, 5)
    .map((comment) => `- ${commentAuthor(comment, appId, botOpenId)}：${clip(comment.content, 300)}`);
}

function commentBlock(args: {
  comments: TaskComment[];
  commentsOk: boolean;
  appId: string;
  botOpenId: string;
}): string {
  if (!args.commentsOk) return "暂时无法读取";
  const lines = commentSummaryLines(args.comments, args.appId, args.botOpenId);
  if (lines.length === 0) return "无";
  return `\n${lines.join("\n")}`;
}

function attachmentBlock(attachments: TaskAttachment[], ok: boolean): string {
  if (!ok) return "暂时无法读取";
  if (attachments.length === 0) return "无";
  const lines = attachments.slice(0, 20).map((item) => {
    const size = item.size !== undefined ? `，${item.size} 字节` : "";
    const url = item.url ? `\n  ${item.url}` : "";
    return `- ${item.name}${size}，attachment_guid=${item.guid}${url}`;
  });
  lines.push("临时下载链接约 3 分钟有效，过期可调用 feishu_task_get_attachment 刷新。");
  return `\n${lines.join("\n")}`;
}

function statusLine(args: {
  completed: boolean;
  agentTaskStatus?: string;
  agentTaskProgress?: string;
}): string {
  const parts = [args.completed ? "已完成" : "未完成"];
  if (args.agentTaskStatus) parts.push(`智能体状态 ${clip(args.agentTaskStatus, 80)}`);
  if (args.agentTaskProgress) parts.push(`进度 ${clip(args.agentTaskProgress, 80)}`);
  return parts.join("；");
}

function commentAuthor(comment: TaskComment, appId: string, botOpenId: string): string {
  if (commentIsFromApp(comment, appId, botOpenId)) return "本应用";
  const human = humanMember(comment.creator, appId, botOpenId);
  return human?.name || "某人";
}

function humanMember(
  member: TaskMember | undefined,
  appId: string,
  botOpenId: string
): { openId: string; name?: string } | undefined {
  if (!member || member.type === "app") return undefined;
  if (member.id === appId || member.id === botOpenId) return undefined;
  if (!OPEN_ID_RE.test(member.id)) return undefined;
  const name = usableSpeakerName(member.name, member.id);
  return name ? { openId: member.id, name } : { openId: member.id };
}

function readEventTypes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !EVENT_TYPE_RE.test(item)) continue;
    if (!out.includes(item)) out.push(item);
  }
  return out.slice(0, 32);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function clip(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max)}…`;
}
