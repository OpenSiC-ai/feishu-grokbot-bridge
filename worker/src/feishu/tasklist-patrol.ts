import type { BindingConfig } from "../config";
import { buildGrokTasklistPatrolDispatchBody } from "../grok/dispatch-body";
import { dispatchGrokRoutineWebhook } from "../grok/webhook-dispatch";
import { directHourBucket, dispatchDedupKey, newCapabilityToken, newCorrelationId } from "../lib/id";
import { safeJsonForLog } from "../lib/redact";
import { OPEN_ID_RE } from "../relay/direct-target";
import type { RelayStore, TaskPatrolSnapshot } from "../store/relay-store";
import type { GrokTasklistPatrolDispatchBody } from "../types";
import { commentIsFromApp } from "./task-event";
import {
  newestFirst,
  openFeishuTaskSession,
  safePublicLabel,
  type FeishuTaskDetail,
  type FeishuTaskSession,
  type TaskComment,
  type TaskMember,
} from "./task-api";

/** Hourly, on the hour, all day. The one-minute cron stays for timeout notices. */
export const TASKLIST_PATROL_CRON = "0 * * * *";

export const TASKLIST_PATROL_LIMITS = {
  maxBots: 20,
  maxListsPerBot: 20,
  maxTasksPerList: 40,
  maxTasksPerBot: 80,
  maxPages: 4,
  pageSize: 50,
} as const;

const CHANGE_ORDER = ["新增", "内容更新", "新评论", "新附件", "已完成", "已移出清单"] as const;
export type TasklistChangeType = (typeof CHANGE_ORDER)[number];

export type TasklistPatrolReport = {
  ok: true;
  bots: number;
  pushed: number;
  skipped?: string;
};

type FingerprintParts = {
  summary: string;
  description: string;
  dueTimestamp: string;
  completedAt: string;
  latestCommentId: string;
  attachmentCount: number;
};

type Change = {
  tasklistGuid: string;
  tasklistName: string;
  tasklistUrl?: string;
  taskGuid: string;
  summary: string;
  changeTypes: TasklistChangeType[];
  due?: string;
  url?: string;
  row: TaskPatrolSnapshot;
};

type ScannedList = {
  guid: string;
  name: string;
  url?: string;
  taskGuids: string[];
  fullyScanned: boolean;
};

export function tasklistMarkerGuid(tasklistGuid: string): string {
  return `marker:${tasklistGuid}`;
}

export function taskPatrolFingerprint(parts: FingerprintParts): string {
  return [
    parts.summary,
    parts.description,
    parts.dueTimestamp,
    parts.completedAt,
    parts.latestCommentId,
    String(parts.attachmentCount),
  ].join("\u001f");
}

/** Open-task diff. Completion and leaving a list are decided by the patrol, not here. */
export function classifyTasklistChange(
  prev: FingerprintParts | undefined,
  next: FingerprintParts,
  selfComment: boolean
): TasklistChangeType[] {
  if (!prev) return ["新增"];
  const types: TasklistChangeType[] = [];
  if (
    prev.summary !== next.summary ||
    prev.description !== next.description ||
    prev.dueTimestamp !== next.dueTimestamp
  ) {
    types.push("内容更新");
  }
  if (prev.latestCommentId !== next.latestCommentId && next.latestCommentId && !selfComment) types.push("新评论");
  if (prev.attachmentCount >= 0 && next.attachmentCount >= 0 && next.attachmentCount > prev.attachmentCount) {
    types.push("新附件");
  }
  return orderChangeTypes(types);
}

/**
 * After this relay's own task write, fold the new fields into the snapshot.
 * The next patrol then sees no diff. A missing row is left alone.
 * Failure here does not undo the Feishu write.
 */
export async function noteTaskPatrolSelfWrite(
  store: RelayStore,
  args: {
    bindingId: string;
    taskGuid: string;
    nowMs: number;
    summary?: string;
    description?: string;
    commentId?: string;
    completedAt?: string;
  }
): Promise<void> {
  try {
    if (!(await store.tasklistPatrolReady())) return;
    const existing = await store.getTaskPatrolSnapshot(args.bindingId, args.taskGuid);
    if (!existing || existing.presence === "marker") return;
    const next: TaskPatrolSnapshot = { ...existing, seenAtMs: args.nowMs };
    if (args.summary !== undefined) next.summary = args.summary;
    if (args.description !== undefined) next.description = args.description;
    if (args.commentId) next.latestCommentId = args.commentId;
    if (args.completedAt !== undefined) {
      next.completedAt = args.completedAt;
      if (args.completedAt !== "0") next.presence = "completed";
      else if (next.presence === "completed") next.presence = "listed";
    }
    next.fingerprint = taskPatrolFingerprint(next);
    await store.upsertTaskPatrolSnapshot(next);
  } catch {
    logPatrol({ action: "snapshot_refresh_failed" });
  }
}

export async function runTasklistPatrol(args: {
  bindings: BindingConfig[];
  egressLive: boolean;
  dispatchLive: boolean;
  liveUntilMs: number | null;
  nowMs: number;
  capabilityTtlMs: number;
  fetchImpl?: typeof fetch;
  store: RelayStore;
}): Promise<TasklistPatrolReport> {
  if (!args.egressLive) {
    logPatrol({ action: "skipped", detail: "feishu_egress_disabled" });
    return { ok: true, bots: 0, pushed: 0, skipped: "feishu_egress_disabled" };
  }
  if (!(await args.store.tasklistPatrolReady())) {
    logPatrol({ action: "skipped", detail: "tasklist_patrol_store_unavailable" });
    return { ok: true, bots: 0, pushed: 0, skipped: "tasklist_patrol_store_unavailable" };
  }
  const bindings = args.bindings.slice(0, TASKLIST_PATROL_LIMITS.maxBots);
  if (args.bindings.length > bindings.length) logPatrol({ action: "capped", detail: "bot_scan_capped" });
  let bots = 0;
  let pushed = 0;
  for (const binding of bindings) {
    try {
      const result = await patrolBinding(binding, args);
      if (result === "opened") bots += 1;
      if (result === "pushed") {
        bots += 1;
        pushed += 1;
      }
    } catch {
      logPatrol({ binding_id: binding.bindingId, action: "failed", detail: "patrol_failed" });
    }
  }
  return { ok: true, bots, pushed };
}

async function patrolBinding(
  binding: BindingConfig,
  args: {
    dispatchLive: boolean;
    liveUntilMs: number | null;
    nowMs: number;
    capabilityTtlMs: number;
    fetchImpl?: typeof fetch;
    store: RelayStore;
  }
): Promise<"skipped" | "opened" | "pushed"> {
  const opened = openFeishuTaskSession(binding, { fetchImpl: args.fetchImpl });
  if (!opened.ok) {
    logPatrol({ binding_id: binding.bindingId, action: "skipped", detail: opened.error });
    return "skipped";
  }
  const session = opened.session;
  const listed = await loadTasklists(session, binding.bindingId);
  if (listed.kind === "permission") return "opened";
  if (listed.kind === "stop") return "opened";
  const initial = await args.store.listTaskPatrolSnapshots(binding.bindingId);
  const known = new Set(initial.map((row) => row.tasklistGuid));
  const byGuid = new Map(initial.map((row) => [row.taskGuid, row]));
  const scanned: ScannedList[] = [];
  let tasksSeen = 0;
  for (const list of listed.tasklists.slice(0, TASKLIST_PATROL_LIMITS.maxListsPerBot)) {
    if (tasksSeen >= TASKLIST_PATROL_LIMITS.maxTasksPerBot) {
      logPatrol({ binding_id: binding.bindingId, action: "capped", detail: "task_scan_capped" });
      break;
    }
    const tasks = await loadOpenTaskGuids(session, binding.bindingId, list.guid, tasksSeen);
    if (tasks.kind === "permission") continue;
    if (tasks.kind === "stop") return "opened";
    if (tasks.kind === "unavailable") continue;
    tasksSeen += tasks.guids.length;
    scanned.push({
      guid: list.guid,
      name: list.name,
      url: list.url,
      taskGuids: tasks.guids,
      fullyScanned: tasks.fullyScanned && !listed.capped,
    });
  }
  const listsCapped = listed.capped || listed.tasklists.length > TASKLIST_PATROL_LIMITS.maxListsPerBot;
  const openGuids = new Set(scanned.flatMap((list) => list.taskGuids));
  const fullLists = new Set(scanned.filter((list) => list.fullyScanned).map((list) => list.guid));
  const quiet: TaskPatrolSnapshot[] = [];
  const deferred: Change[] = [];
  const botOpenId = binding.botOpenId ?? "";

  for (const list of scanned) {
    const baseline = !known.has(list.guid);
    const observed: Array<{ task: FeishuTaskDetail; commentId: string; attachmentCount: number; selfComment: boolean }> = [];
    let detailFailed = false;
    for (const taskGuid of list.taskGuids) {
      const viewed = await viewTask(session, taskGuid, byGuid.get(taskGuid), binding.feishuAppId, botOpenId);
      if (viewed === "rate") return "opened";
      if (viewed === "skip") {
        detailFailed = true;
        logPatrol({
          binding_id: binding.bindingId,
          action: "skipped",
          detail: "task_detail_unavailable",
          tasklist_guid: list.guid,
        });
        continue;
      }
      observed.push(viewed);
    }
    if (baseline && detailFailed) {
      logPatrol({
        binding_id: binding.bindingId,
        action: "skipped",
        detail: "baseline_incomplete",
        tasklist_guid: list.guid,
      });
      continue;
    }
    quiet.push(markerRow(binding.bindingId, list, args.nowMs));
    for (const item of observed) {
      const previous = byGuid.get(item.task.taskGuid);
      const parts = fingerprintParts(item.task, item.commentId, item.attachmentCount);
      const assignee = appIsAssignee(item.task.members, binding.feishuAppId, botOpenId);
      let types: TasklistChangeType[] = [];
      if (!baseline && !assignee) {
        if (!previous || previous.presence === "marker" || previous.presence !== "listed") types = ["新增"];
        else types = classifyTasklistChange(previous, parts, item.selfComment);
      }
      const row = snapshotRow({
        bindingId: binding.bindingId,
        list,
        task: item.task,
        commentId: item.commentId,
        attachmentCount: item.attachmentCount,
        nowMs: args.nowMs,
        presence: "listed",
        lastNotifiedAt: previous?.lastNotifiedAt,
      });
      if (baseline || types.length === 0) quiet.push(row);
      else deferred.push(changeFrom(list, item.task, types, row));
    }
  }

  if (!listsCapped) {
    for (const row of initial) {
      if (row.presence !== "listed" || row.taskGuid.startsWith("marker:")) continue;
      if (!fullLists.has(row.tasklistGuid) || openGuids.has(row.taskGuid)) continue;
      const confirmed = await session.getTask(row.taskGuid);
      if (!confirmed.ok) {
        if (confirmed.error === "feishu_rate_limited") return "opened";
        logPatrol({
          binding_id: binding.bindingId,
          action: "skipped",
          detail: "task_confirm_unavailable",
          tasklist_guid: row.tasklistGuid,
        });
        continue;
      }
      const assignee = appIsAssignee(confirmed.task.members, binding.feishuAppId, botOpenId);
      const presence = confirmed.task.completed ? "completed" : "removed";
      const updated = snapshotRow({
        bindingId: binding.bindingId,
        list: { guid: row.tasklistGuid, name: row.tasklistName },
        task: confirmed.task,
        commentId: row.latestCommentId,
        attachmentCount: row.attachmentCount,
        nowMs: args.nowMs,
        presence,
        lastNotifiedAt: row.lastNotifiedAt,
      });
      if (assignee) quiet.push(updated);
      else {
        const type: TasklistChangeType = presence === "completed" ? "已完成" : "已移出清单";
        deferred.push({
          tasklistGuid: row.tasklistGuid,
          tasklistName: row.tasklistName,
          taskGuid: confirmed.task.taskGuid,
          summary: safePublicLabel(confirmed.task.summary, 200, "无标题"),
          changeTypes: [type],
          due: confirmed.task.due,
          url: confirmed.task.url,
          row: updated,
        });
      }
    }
  }

  for (const row of quiet) await args.store.upsertTaskPatrolSnapshot(row);
  if (deferred.length === 0) return "opened";
  const sent = await dispatchChanges(binding, deferred, args);
  if (!sent) return "opened";
  for (const change of deferred) {
    await args.store.upsertTaskPatrolSnapshot({ ...change.row, lastNotifiedAt: args.nowMs });
  }
  return "pushed";
}

async function dispatchChanges(
  binding: BindingConfig,
  changes: Change[],
  args: {
    dispatchLive: boolean;
    liveUntilMs: number | null;
    nowMs: number;
    capabilityTtlMs: number;
    fetchImpl?: typeof fetch;
    store: RelayStore;
  }
): Promise<boolean> {
  const tasklists = groupChanges(changes);
  const text = renderPatrolText(tasklists);
  const capabilityToken = newCapabilityToken();
  const correlationId = newCorrelationId();
  const bucket = directHourBucket(args.nowMs);
  const senderOpenId = binding.botOpenId && OPEN_ID_RE.test(binding.botOpenId) ? binding.botOpenId : "tasklist-patrol";
  await args.store.putContext({
    capabilityToken,
    correlationId,
    bindingId: binding.bindingId,
    feishuAppId: binding.feishuAppId,
    grokBotId: binding.grokBotId,
    chatId: `tasklist:${bucket}`,
    chatKind: "p2p",
    relayKind: "tasklist",
    messageId: `tasklist:${bucket}`,
    senderOpenId,
    userText: text.slice(0, 4_000),
    createdAtMs: args.nowMs,
    expiresAtMs: args.nowMs + args.capabilityTtlMs,
    mentionedBot: false,
    replyCompleted: false,
    reactionState: "none",
  });
  const body = buildGrokTasklistPatrolDispatchBody({
    capabilityToken,
    correlationId,
    bindingId: binding.bindingId,
    grokBotId: binding.grokBotId,
    feishuAppId: binding.feishuAppId,
    tasklists,
    text,
  });
  const dispatch = await dispatchGrokRoutineWebhook(binding, body, {
    dispatchLive: args.dispatchLive,
    liveUntilMs: args.liveUntilMs ?? undefined,
    nowMs: () => args.nowMs,
    fetchImpl: args.fetchImpl,
  });
  await args.store.recordDispatch({
    idempotencyKey: dispatchDedupKey(binding.feishuAppId, `tasklist:${correlationId}`),
    status: dispatch.ok ? "accepted" : "failed",
    httpStatus: dispatch.httpStatus,
    atMs: args.nowMs,
  });
  if (!dispatch.ok) {
    await args.store.deleteContext(capabilityToken);
    logPatrol({ binding_id: binding.bindingId, action: "failed", detail: "dispatch_failed" });
    return false;
  }
  logPatrol({
    binding_id: binding.bindingId,
    action: "dispatched",
    detail: args.dispatchLive ? `http_${dispatch.httpStatus}` : "grok_dispatch_suppressed",
    tasklists: tasklists.length,
    changes: changes.length,
  });
  return true;
}

async function loadTasklists(
  session: FeishuTaskSession,
  bindingId: string
): Promise<
  | { kind: "ok"; tasklists: Array<{ guid: string; name: string; url?: string }>; capped: boolean }
  | { kind: "permission" }
  | { kind: "stop" }
> {
  const tasklists: Array<{ guid: string; name: string; url?: string }> = [];
  let pageToken: string | undefined;
  let capped = false;
  for (let page = 0; page < TASKLIST_PATROL_LIMITS.maxPages; page += 1) {
    const loaded = await session.listTasklists({ pageSize: TASKLIST_PATROL_LIMITS.pageSize, pageToken });
    if (!loaded.ok) {
      if (loaded.error === "feishu_permission_denied") {
        logPatrol({ binding_id: bindingId, action: "skipped", detail: "tasklist_permission_denied" });
        return { kind: "permission" };
      }
      if (loaded.error === "feishu_rate_limited") {
        logPatrol({ binding_id: bindingId, action: "skipped", detail: "feishu_rate_limited" });
        return { kind: "stop" };
      }
      logPatrol({ binding_id: bindingId, action: "skipped", detail: "tasklist_unavailable" });
      return { kind: "stop" };
    }
    tasklists.push(...loaded.tasklists);
    if (!loaded.hasMore || !loaded.pageToken) return { kind: "ok", tasklists, capped };
    pageToken = loaded.pageToken;
  }
  capped = true;
  logPatrol({ binding_id: bindingId, action: "capped", detail: "tasklist_page_capped" });
  return { kind: "ok", tasklists, capped };
}

async function loadOpenTaskGuids(
  session: FeishuTaskSession,
  bindingId: string,
  tasklistGuid: string,
  already: number
): Promise<
  { kind: "ok"; guids: string[]; fullyScanned: boolean } | { kind: "permission" } | { kind: "stop" } | { kind: "unavailable" }
> {
  const guids: string[] = [];
  let pageToken: string | undefined;
  const room = TASKLIST_PATROL_LIMITS.maxTasksPerBot - already;
  for (let page = 0; page < TASKLIST_PATROL_LIMITS.maxPages; page += 1) {
    const loaded = await session.listTasklistTasks({
      tasklistGuid,
      completed: false,
      pageSize: TASKLIST_PATROL_LIMITS.pageSize,
      pageToken,
    });
    if (!loaded.ok) {
      if (loaded.error === "feishu_permission_denied") {
        logPatrol({
          binding_id: bindingId,
          action: "skipped",
          detail: "tasklist_tasks_permission_denied",
          tasklist_guid: tasklistGuid,
        });
        return { kind: "permission" };
      }
      if (loaded.error === "feishu_rate_limited") {
        logPatrol({ binding_id: bindingId, action: "skipped", detail: "feishu_rate_limited", tasklist_guid: tasklistGuid });
        return { kind: "stop" };
      }
      logPatrol({ binding_id: bindingId, action: "skipped", detail: "tasklist_tasks_unavailable", tasklist_guid: tasklistGuid });
      return { kind: "unavailable" };
    }
    for (const task of loaded.tasks) {
      if (guids.length >= TASKLIST_PATROL_LIMITS.maxTasksPerList || guids.length >= room) {
        logPatrol({ binding_id: bindingId, action: "capped", detail: "task_scan_capped", tasklist_guid: tasklistGuid });
        return { kind: "ok", guids, fullyScanned: false };
      }
      guids.push(task.taskGuid);
    }
    if (!loaded.hasMore || !loaded.pageToken) return { kind: "ok", guids, fullyScanned: true };
    pageToken = loaded.pageToken;
  }
  logPatrol({ binding_id: bindingId, action: "capped", detail: "task_page_capped", tasklist_guid: tasklistGuid });
  return { kind: "ok", guids, fullyScanned: false };
}

async function viewTask(
  session: FeishuTaskSession,
  taskGuid: string,
  previous: TaskPatrolSnapshot | undefined,
  appId: string,
  botOpenId: string
): Promise<
  | { task: FeishuTaskDetail; commentId: string; attachmentCount: number; selfComment: boolean }
  | "skip"
  | "rate"
> {
  const detail = await session.getTask(taskGuid);
  if (!detail.ok) return detail.error === "feishu_rate_limited" ? "rate" : "skip";
  const comments = await session.listComments(taskGuid, 5);
  if (!comments.ok && comments.error === "feishu_rate_limited") return "rate";
  const attachments = await session.listTaskAttachments(taskGuid, 50);
  if (!attachments.ok && attachments.error === "feishu_rate_limited") return "rate";
  const latest = comments.ok ? newestFirst(comments.comments)[0] : undefined;
  const commentId = comments.ok ? latest?.id ?? "" : previous?.latestCommentId ?? "";
  const attachmentCount = attachments.ok
    ? attachments.attachments.length
    : previous && previous.attachmentCount >= 0
      ? previous.attachmentCount
      : -1;
  return {
    task: detail.task,
    commentId,
    attachmentCount,
    selfComment: Boolean(latest && commentIsSelf(latest, appId, botOpenId)),
  };
}

function commentIsSelf(comment: TaskComment, appId: string, botOpenId: string): boolean {
  if (comment.creator?.type === "app" && comment.creator.id === appId) return true;
  return commentIsFromApp(comment, appId, botOpenId);
}

function appIsAssignee(members: TaskMember[], appId: string, botOpenId: string): boolean {
  return members.some((member) => {
    if (member.role !== "assignee") return false;
    return member.id === appId || (Boolean(botOpenId) && member.id === botOpenId);
  });
}

function fingerprintParts(task: FeishuTaskDetail, commentId: string, attachmentCount: number): FingerprintParts {
  return {
    summary: task.summary,
    description: task.description,
    dueTimestamp: task.dueTimestamp,
    completedAt: task.completedAt,
    latestCommentId: commentId,
    attachmentCount,
  };
}

function snapshotRow(args: {
  bindingId: string;
  list: { guid: string; name: string };
  task: FeishuTaskDetail;
  commentId: string;
  attachmentCount: number;
  nowMs: number;
  presence: TaskPatrolSnapshot["presence"];
  lastNotifiedAt?: number;
}): TaskPatrolSnapshot {
  const parts = fingerprintParts(args.task, args.commentId, args.attachmentCount);
  return {
    bindingId: args.bindingId,
    taskGuid: args.task.taskGuid,
    tasklistGuid: args.list.guid,
    tasklistName: args.list.name,
    summary: parts.summary,
    description: parts.description,
    updatedAt: args.task.updatedAt,
    completedAt: args.presence === "completed" ? parts.completedAt || String(args.nowMs) : parts.completedAt,
    dueTimestamp: parts.dueTimestamp,
    latestCommentId: parts.latestCommentId,
    attachmentCount: parts.attachmentCount,
    fingerprint: taskPatrolFingerprint(parts),
    ...(args.lastNotifiedAt !== undefined ? { lastNotifiedAt: args.lastNotifiedAt } : {}),
    seenAtMs: args.nowMs,
    presence: args.presence,
  };
}

function markerRow(bindingId: string, list: ScannedList, nowMs: number): TaskPatrolSnapshot {
  return {
    bindingId,
    taskGuid: tasklistMarkerGuid(list.guid),
    tasklistGuid: list.guid,
    tasklistName: list.name,
    summary: "",
    description: "",
    updatedAt: "",
    completedAt: "0",
    dueTimestamp: "",
    latestCommentId: "",
    attachmentCount: 0,
    fingerprint: "",
    seenAtMs: nowMs,
    presence: "marker",
  };
}

function changeFrom(
  list: ScannedList,
  task: FeishuTaskDetail,
  types: TasklistChangeType[],
  row: TaskPatrolSnapshot
): Change {
  return {
    tasklistGuid: list.guid,
    tasklistName: list.name,
    tasklistUrl: list.url,
    taskGuid: task.taskGuid,
    summary: safePublicLabel(task.summary, 200, "无标题"),
    changeTypes: types,
    due: task.due,
    url: task.url,
    row,
  };
}

function groupChanges(changes: Change[]): GrokTasklistPatrolDispatchBody["tasklists"] {
  const groups: GrokTasklistPatrolDispatchBody["tasklists"] = [];
  for (const change of changes) {
    let group = groups.find((item) => item.tasklist_guid === change.tasklistGuid);
    if (!group) {
      group = {
        tasklist_guid: change.tasklistGuid,
        name: safePublicLabel(change.tasklistName, 200, "未命名清单"),
        ...(change.tasklistUrl ? { url: change.tasklistUrl } : {}),
        changes: [],
      };
      groups.push(group);
    }
    group.changes.push({
      task_guid: change.taskGuid,
      summary: change.summary,
      change_types: change.changeTypes,
      ...(change.due ? { due: change.due } : {}),
      ...(change.url ? { url: change.url } : {}),
    });
  }
  return groups;
}

function renderPatrolText(tasklists: GrokTasklistPatrolDispatchBody["tasklists"]): string {
  const lines = ["飞书任务清单巡检"];
  for (const list of tasklists) {
    lines.push(`清单：${list.name}（${list.tasklist_guid}）`);
    for (const change of list.changes) {
      lines.push(`- ${change.change_types.join("、")} ${change.summary}（${change.task_guid}）`);
    }
  }
  const text = lines.join("\n");
  return text.length > 6_000 ? `${text.slice(0, 6_000)}…` : text;
}

function orderChangeTypes(types: TasklistChangeType[]): TasklistChangeType[] {
  return CHANGE_ORDER.filter((item) => types.includes(item));
}

function logPatrol(fields: Record<string, unknown>): void {
  console.log(safeJsonForLog({ msg: "feishu_tasklist_patrol", ...fields }));
}
