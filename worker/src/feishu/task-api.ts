import type { BindingConfig } from "../config";
import { feishuOrigin, fetchTenantToken, fetchWithTimeout } from "./tenant";

const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;
const TASK_GUID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,99}$/;
const RAW_ID_PREFIX = /^(ou_|oc_|om_|on_|cli_|ud_)/i;
/** Platform no-permission, and the task v2 variant used when attachment scope is missing. */
export const TASK_ATTACHMENT_PERMISSION_CODES = new Set([99991672, 1470403]);
/** Same permission family for tasklist reads. 99991663 is the app-scope denial used by other Feishu APIs. */
export const TASK_PERMISSION_CODES = new Set([99991663, 99991672, 1470403]);
const PAGE_TOKEN_RE = /^[A-Za-z0-9._~-]{1,256}$/;
const COMMENT_ID_RE = /^[0-9]{1,20}$/;
const STEP_TIME_RE = /^[0-9]{1,16}$/;

export type TaskApiError =
  | "feishu_egress_not_configured"
  | "feishu_token_failed"
  | "feishu_api_error"
  | "feishu_permission_denied"
  | "feishu_rate_limited"
  | "feishu_reply_unknown";

export type TaskMember = {
  id: string;
  type?: string;
  role?: string;
  name?: string;
};

export type FeishuTaskDetail = {
  taskGuid: string;
  summary: string;
  description: string;
  completed: boolean;
  /** Raw completed_at. "0" when the task is open. */
  completedAt: string;
  /** Raw updated_at milliseconds, or empty when the payload omitted it. */
  updatedAt: string;
  /** Raw due timestamp milliseconds, or empty when unset. */
  dueTimestamp: string;
  start?: string;
  due?: string;
  url?: string;
  agentTaskStatus?: string;
  agentTaskProgress?: string;
  members: TaskMember[];
  creator?: TaskMember;
};

export type FeishuTasklist = {
  guid: string;
  name: string;
  url?: string;
};

export type FeishuTasklistTask = {
  taskGuid: string;
  summary: string;
  completed: boolean;
  due?: string;
  url?: string;
};

export type TaskComment = {
  id?: string;
  content: string;
  createdAt?: string;
  replyToCommentId?: string;
  creator?: TaskMember;
};

/** Safe attachment fields. Uploader ids and other raw user ids are never copied. */
export type TaskAttachment = {
  guid: string;
  name: string;
  size?: number;
  url?: string;
  uploadedAt?: string;
  resource?: { type: "task"; id: string };
};

export type TaskStepInput = {
  content: string;
  quote?: string;
  timestamp?: string;
};

export function isTaskGuid(value: string): boolean {
  return TASK_GUID_RE.test(value) && !RAW_ID_PREFIX.test(value);
}

/** Attachment guids use the same shape as task guids. open_id and chat_id prefixes are rejected. */
export function isAttachmentGuid(value: string): boolean {
  return isTaskGuid(value);
}

export function isCommentId(value: string): boolean {
  return COMMENT_ID_RE.test(value);
}

/** Newest comment first. Equal timestamps keep the incoming order, which is desc from the API. */
export function newestFirst(comments: TaskComment[]): TaskComment[] {
  return comments
    .map((comment, index) => ({ comment, index }))
    .sort((a, b) => {
      const delta = Number(b.comment.createdAt ?? 0) - Number(a.comment.createdAt ?? 0);
      if (delta !== 0 && Number.isFinite(delta)) return delta;
      return a.index - b.index;
    })
    .map((item) => item.comment);
}

type SessionDeps = {
  fetchImpl?: typeof fetch;
  tokenTimeoutMs?: number;
  requestTimeoutMs?: number;
};

export class FeishuTaskSession {
  private tokenValue: string | undefined;

  constructor(
    private readonly binding: BindingConfig,
    private readonly origin: string,
    private readonly deps: SessionDeps
  ) {}

  async getTask(taskGuid: string): Promise<{ ok: true; task: FeishuTaskDetail } | { ok: false; error: TaskApiError }> {
    const loaded = await this.call(
      "GET",
      `/open-apis/task/v2/tasks/${encodeURIComponent(taskGuid)}?user_id_type=open_id`,
      undefined,
      false
    );
    if (!loaded.ok) return loaded;
    const task = readTaskDetail(loaded.data, taskGuid);
    if (!task) return { ok: false, error: "feishu_api_error" };
    return { ok: true, task };
  }

  async listTasklists(args: {
    pageSize: number;
    pageToken?: string;
  }): Promise<
    { ok: true; tasklists: FeishuTasklist[]; hasMore: boolean; pageToken?: string } | { ok: false; error: TaskApiError }
  > {
    const size = Math.min(50, Math.max(1, Math.floor(args.pageSize)));
    const query = new URLSearchParams({ page_size: String(size), user_id_type: "open_id" });
    if (args.pageToken) query.set("page_token", args.pageToken);
    const loaded = await this.callObserved("GET", `/open-apis/task/v2/tasklists?${query.toString()}`, undefined, false);
    if (!loaded.ok) return loaded;
    const page = readPage(loaded.data);
    return { ok: true, tasklists: readTasklists(loaded.data).slice(0, size), ...page };
  }

  async listTasklistTasks(args: {
    tasklistGuid: string;
    completed?: boolean;
    pageSize: number;
    pageToken?: string;
  }): Promise<
    { ok: true; tasks: FeishuTasklistTask[]; hasMore: boolean; pageToken?: string } | { ok: false; error: TaskApiError }
  > {
    if (!isTaskGuid(args.tasklistGuid)) return { ok: false, error: "feishu_api_error" };
    const size = Math.min(50, Math.max(1, Math.floor(args.pageSize)));
    const query = new URLSearchParams({ page_size: String(size), user_id_type: "open_id" });
    if (args.completed !== undefined) query.set("completed", args.completed ? "true" : "false");
    if (args.pageToken) query.set("page_token", args.pageToken);
    const loaded = await this.callObserved(
      "GET",
      `/open-apis/task/v2/tasklists/${encodeURIComponent(args.tasklistGuid)}/tasks?${query.toString()}`,
      undefined,
      false
    );
    if (!loaded.ok) return loaded;
    const page = readPage(loaded.data);
    return { ok: true, tasks: readTasklistTasks(loaded.data).slice(0, size), ...page };
  }

  async listComments(
    taskGuid: string,
    pageSize: number
  ): Promise<{ ok: true; comments: TaskComment[] } | { ok: false; error: TaskApiError }> {
    const size = Math.min(50, Math.max(1, Math.floor(pageSize)));
    const query = new URLSearchParams({
      resource_type: "task",
      resource_id: taskGuid,
      page_size: String(size),
      user_id_type: "open_id",
      direction: "desc",
    });
    const loaded = await this.call("GET", `/open-apis/task/v2/comments?${query.toString()}`, undefined, false);
    if (!loaded.ok) return loaded;
    return { ok: true, comments: readComments(loaded.data).slice(0, size) };
  }

  /**
   * List task attachments. A missing scope (99991672 / 1470403), timeout, or other
   * API failure stays `{ ok: false }` so a task wake can continue without the list.
   */
  async listTaskAttachments(
    taskGuid: string,
    pageSize: number
  ): Promise<{ ok: true; attachments: TaskAttachment[] } | { ok: false; error: TaskApiError }> {
    if (!isTaskGuid(taskGuid)) return { ok: false, error: "feishu_api_error" };
    const size = Math.min(50, Math.max(1, Math.floor(pageSize)));
    const query = new URLSearchParams({
      resource_type: "task",
      resource_id: taskGuid,
      page_size: String(size),
      user_id_type: "open_id",
    });
    const loaded = await this.call("GET", `/open-apis/task/v2/attachments?${query.toString()}`, undefined, false);
    if (!loaded.ok) return loaded;
    return { ok: true, attachments: readAttachments(loaded.data).slice(0, size) };
  }

  /** Fetch one attachment, including a fresh temporary download url. */
  async getTaskAttachment(
    attachmentGuid: string
  ): Promise<{ ok: true; attachment: TaskAttachment } | { ok: false; error: TaskApiError }> {
    if (!isAttachmentGuid(attachmentGuid)) return { ok: false, error: "feishu_api_error" };
    const loaded = await this.call(
      "GET",
      `/open-apis/task/v2/attachments/${encodeURIComponent(attachmentGuid)}?user_id_type=open_id`,
      undefined,
      false
    );
    if (!loaded.ok) return loaded;
    const attachment = readAttachment(readObject(loaded.data).attachment);
    if (!attachment) return { ok: false, error: "feishu_api_error" };
    return { ok: true, attachment };
  }

  async createComment(args: {
    taskGuid: string;
    content: string;
    replyToCommentId?: string;
  }): Promise<{ ok: true; commentId?: string } | { ok: false; error: TaskApiError }> {
    const body: Record<string, string> = {
      content: args.content,
      resource_type: "task",
      resource_id: args.taskGuid,
    };
    if (args.replyToCommentId) body.reply_to_comment_id = args.replyToCommentId;
    const loaded = await this.call("POST", "/open-apis/task/v2/comments?user_id_type=open_id", body, true);
    if (!loaded.ok) return loaded;
    const comment = readObject(readObject(loaded.data).comment);
    const id = typeof comment.id === "string" && isCommentId(comment.id) ? comment.id : undefined;
    return { ok: true, commentId: id };
  }

  async patchTask(
    taskGuid: string,
    task: Record<string, string>,
    updateFields: string[]
  ): Promise<{ ok: true } | { ok: false; error: TaskApiError }> {
    const loaded = await this.call(
      "PATCH",
      `/open-apis/task/v2/tasks/${encodeURIComponent(taskGuid)}`,
      { task, update_fields: updateFields },
      true
    );
    return loaded.ok ? { ok: true } : loaded;
  }

  async appendSteps(args: {
    taskGuid: string;
    steps: TaskStepInput[];
    idempotentKey?: string;
  }): Promise<{ ok: true } | { ok: false; error: TaskApiError }> {
    const body: Record<string, unknown> = {
      task_guid: args.taskGuid,
      task_steps: args.steps.map((step) => {
        const item: Record<string, string> = { content: step.content };
        if (step.quote) item.quote = step.quote;
        if (step.timestamp && STEP_TIME_RE.test(step.timestamp)) item.timestamp = step.timestamp;
        return item;
      }),
    };
    if (args.idempotentKey) body.idempotent_key = args.idempotentKey;
    const loaded = await this.call("POST", "/open-apis/task/v2/agent_task_step_info/append_task_steps", body, true);
    return loaded.ok ? { ok: true } : loaded;
  }

  async registerAgent(): Promise<{ ok: true; appName?: string } | { ok: false; error: TaskApiError }> {
    const loaded = await this.call("POST", "/open-apis/task/v2/agent/register_agent", undefined, true);
    if (!loaded.ok) return loaded;
    const agent = readObject(readObject(loaded.data).agent);
    const appName = typeof agent.app_name === "string" ? clipPublicName(agent.app_name) : undefined;
    return { ok: true, appName };
  }

  async subscribeTasks(): Promise<{ ok: true } | { ok: false; error: TaskApiError }> {
    const loaded = await this.call(
      "POST",
      "/open-apis/task/v2/task_v2/task_subscription?user_id_type=open_id",
      {},
      true
    );
    return loaded.ok ? { ok: true } : loaded;
  }

  private async token(): Promise<{ ok: true; token: string } | { ok: false; error: TaskApiError }> {
    if (this.tokenValue) return { ok: true, token: this.tokenValue };
    const secret = this.binding.feishuAppSecret?.trim() ?? "";
    const fetched = await fetchTenantToken(
      this.deps.fetchImpl ?? fetch,
      this.origin,
      this.binding.feishuAppId,
      secret,
      this.deps.tokenTimeoutMs ?? 4_000
    );
    if (!fetched.ok) return { ok: false, error: "feishu_token_failed" };
    this.tokenValue = fetched.token;
    return { ok: true, token: fetched.token };
  }

  /** Existing task tools keep permission failures as feishu_api_error. */
  private async call(
    method: string,
    path: string,
    body: unknown,
    mutation: boolean
  ): Promise<{ ok: true; data: unknown } | { ok: false; error: TaskApiError }> {
    const loaded = await this.callObserved(method, path, body, mutation);
    if (!loaded.ok && loaded.error === "feishu_permission_denied") return { ok: false, error: "feishu_api_error" };
    return loaded;
  }

  private async callObserved(
    method: string,
    path: string,
    body: unknown,
    mutation: boolean
  ): Promise<{ ok: true; data: unknown } | { ok: false; error: TaskApiError }> {
    const auth = await this.token();
    if (!auth.ok) return auth;
    const fetchImpl = this.deps.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await fetchWithTimeout(
        fetchImpl,
        `${this.origin}${path}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${auth.token}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json; charset=utf-8" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        this.deps.requestTimeoutMs ?? 8_000
      );
    } catch {
      return { ok: false, error: mutation ? "feishu_reply_unknown" : "feishu_api_error" };
    }
    if (response.status === 429) return { ok: false, error: "feishu_rate_limited" };
    if (response.status === 403) return { ok: false, error: "feishu_permission_denied" };
    if (response.status >= 500 || response.status === 408) {
      return { ok: false, error: mutation ? "feishu_reply_unknown" : "feishu_api_error" };
    }
    let payload: { code?: unknown; data?: unknown };
    try {
      payload = (await response.json()) as { code?: unknown; data?: unknown };
    } catch {
      return { ok: false, error: mutation ? "feishu_reply_unknown" : "feishu_api_error" };
    }
    if (typeof payload.code === "number" && TASK_PERMISSION_CODES.has(payload.code)) {
      return { ok: false, error: "feishu_permission_denied" };
    }
    if (payload.code !== 0) return { ok: false, error: "feishu_api_error" };
    return { ok: true, data: payload.data };
  }
}

export function openFeishuTaskSession(
  binding: BindingConfig,
  deps: SessionDeps = {}
): { ok: true; session: FeishuTaskSession } | { ok: false; error: TaskApiError } {
  const origin = feishuOrigin(binding.feishuDomain);
  const secret = binding.feishuAppSecret?.trim() ?? "";
  if (!origin || !APP_ID_RE.test(binding.feishuAppId) || secret.length < 8) {
    return { ok: false, error: "feishu_egress_not_configured" };
  }
  return { ok: true, session: new FeishuTaskSession(binding, origin, deps) };
}

function readObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function readTaskDetail(data: unknown, taskGuid: string): FeishuTaskDetail | undefined {
  const task = readObject(readObject(data).task);
  if (Object.keys(task).length === 0) return undefined;
  const summary = readPlain(task.summary, 1_000);
  const description = readPlain(task.description, 4_000);
  const url = usableTaskUrl(task.url);
  const status = readPlain(task.agent_task_status, 200);
  const progress = readPlain(task.agent_task_progress, 200);
  const completedRaw = readCompletedAt(task.completed_at);
  return {
    taskGuid,
    summary,
    description,
    completed: completedRaw !== "0",
    completedAt: completedRaw,
    updatedAt: readStamp(task.updated_at) ?? "",
    dueTimestamp: readDueTimestamp(task.due),
    start: formatTaskTime(task.start),
    due: formatTaskTime(task.due),
    url,
    agentTaskStatus: status || undefined,
    agentTaskProgress: progress || undefined,
    members: readMembers(task.members),
    creator: readMember(task.creator),
  };
}

function readComments(data: unknown): TaskComment[] {
  const items = readObject(data).items;
  if (!Array.isArray(items)) return [];
  const comments: TaskComment[] = [];
  for (const item of items) {
    const row = readObject(item);
    const content = readPlain(row.content, 3_000);
    if (!content) continue;
    const id = typeof row.id === "string" && isCommentId(row.id) ? row.id : undefined;
    const reply = typeof row.reply_to_comment_id === "string" && isCommentId(row.reply_to_comment_id)
      ? row.reply_to_comment_id
      : undefined;
    comments.push({
      id,
      content,
      createdAt: readPlain(row.created_at, 32) || undefined,
      replyToCommentId: reply,
      creator: readMember(row.creator),
    });
  }
  return comments;
}

const RAW_ID_IN_TEXT = /(ou_|oc_|om_|on_|ud_)[A-Za-z0-9]/i;

function readAttachments(data: unknown): TaskAttachment[] {
  const items = readObject(data).items;
  if (!Array.isArray(items)) return [];
  const attachments: TaskAttachment[] = [];
  for (const item of items.slice(0, 50)) {
    const attachment = readAttachment(item);
    if (attachment) attachments.push(attachment);
  }
  return attachments;
}

function readAttachment(value: unknown): TaskAttachment | undefined {
  const row = readObject(value);
  const guid = typeof row.guid === "string" ? row.guid.trim() : "";
  if (!isAttachmentGuid(guid)) return undefined;
  const uploadedAt = readStamp(row.uploaded_at);
  const size = readSize(row.size);
  const url = usableAttachmentUrl(row.url);
  const resource = readAttachmentResource(row.resource);
  return {
    guid,
    name: safeAttachmentName(row.name),
    ...(size !== undefined ? { size } : {}),
    ...(url ? { url } : {}),
    ...(uploadedAt ? { uploadedAt } : {}),
    ...(resource ? { resource } : {}),
  };
}

function readAttachmentResource(value: unknown): { type: "task"; id: string } | undefined {
  const row = readObject(value);
  const type = typeof row.type === "string" ? row.type.trim() : "";
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (type !== "task" || !isTaskGuid(id)) return undefined;
  return { type: "task", id };
}

function safeAttachmentName(value: unknown): string {
  if (typeof value !== "string") return "未命名附件";
  const trimmed = value.trim().replace(/\s+/g, " ");
  if (!trimmed || RAW_ID_PREFIX.test(trimmed) || RAW_ID_IN_TEXT.test(trimmed)) return "未命名附件";
  return trimmed.length > 200 ? trimmed.slice(0, 200) : trimmed;
}

function readSize(value: unknown): number | undefined {
  const raw =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^[0-9]{1,16}$/.test(value.trim())
        ? Number(value.trim())
        : undefined;
  if (raw === undefined || !Number.isSafeInteger(raw) || raw < 0) return undefined;
  return raw;
}

function readStamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^[0-9]{1,16}$/.test(trimmed) || trimmed === "0") return undefined;
  return trimmed;
}

export function usableAttachmentUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2_000 || RAW_ID_IN_TEXT.test(trimmed)) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:") return undefined;
    const host = url.hostname.toLowerCase();
    const allowed =
      host === "feishu.cn" ||
      host.endsWith(".feishu.cn") ||
      host === "larksuite.com" ||
      host.endsWith(".larksuite.com") ||
      host.endsWith(".feishucdn.com") ||
      host.endsWith(".larksuitecdn.com");
    if (!allowed) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

function readMembers(value: unknown): TaskMember[] {
  if (!Array.isArray(value)) return [];
  const members: TaskMember[] = [];
  for (const item of value.slice(0, 100)) {
    const member = readMember(item);
    if (member) members.push(member);
  }
  return members;
}

function readMember(value: unknown): TaskMember | undefined {
  const row = readObject(value);
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!id || id.length > 128) return undefined;
  const type = typeof row.type === "string" ? row.type.trim() : undefined;
  const role = typeof row.role === "string" ? row.role.trim() : undefined;
  const name = typeof row.name === "string" ? row.name : undefined;
  return {
    id,
    ...(type ? { type } : {}),
    ...(role ? { role } : {}),
    ...(name ? { name } : {}),
  };
}

function readPlain(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

export function safePageToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!PAGE_TOKEN_RE.test(trimmed) || RAW_ID_PREFIX.test(trimmed)) return undefined;
  return trimmed;
}

export function readDueTimestamp(value: unknown): string {
  const stamp =
    typeof value === "string" || typeof value === "number"
      ? String(value).trim()
      : readPlain(readObject(value).timestamp, 32);
  if (!stamp || stamp === "0" || !/^[0-9]{11,16}$/.test(stamp)) return "";
  return stamp;
}

export function safePublicLabel(value: unknown, max: number, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const stripped = value.replace(/(ou_|oc_|om_|on_|ud_|cli_)[A-Za-z0-9_-]{4,64}/gi, "").trim().replace(/\s+/g, " ");
  if (!stripped) return fallback;
  return stripped.length > max ? stripped.slice(0, max) : stripped;
}

function readCompletedAt(value: unknown): string {
  const stamp = readStamp(value);
  return stamp ?? "0";
}

function readPage(data: unknown): { hasMore: boolean; pageToken?: string } {
  const row = readObject(data);
  const token = safePageToken(row.page_token);
  const hasMore = row.has_more === true && Boolean(token);
  return { hasMore, ...(token && hasMore ? { pageToken: token } : {}) };
}

function readTasklists(data: unknown): FeishuTasklist[] {
  const items = readObject(data).items;
  if (!Array.isArray(items)) return [];
  const lists: FeishuTasklist[] = [];
  for (const item of items.slice(0, 50)) {
    const row = readObject(item);
    const guid = typeof row.guid === "string" ? row.guid.trim() : "";
    if (!isTaskGuid(guid)) continue;
    const url = safeTasklistUrl(row.url);
    lists.push({
      guid,
      name: safePublicLabel(row.name, 200, "未命名清单"),
      ...(url ? { url } : {}),
    });
  }
  return lists;
}

function readTasklistTasks(data: unknown): FeishuTasklistTask[] {
  const items = readObject(data).items;
  if (!Array.isArray(items)) return [];
  const tasks: FeishuTasklistTask[] = [];
  for (const item of items.slice(0, 50)) {
    const row = readObject(item);
    const taskGuid = typeof row.guid === "string" ? row.guid.trim() : "";
    if (!isTaskGuid(taskGuid)) continue;
    const completedRaw = readCompletedAt(row.completed_at);
    const due = formatTaskTime(row.due);
    const url = safeTasklistUrl(row.url);
    tasks.push({
      taskGuid,
      summary: safePublicLabel(row.summary, 1_000, "无标题"),
      completed: completedRaw !== "0",
      ...(due ? { due } : {}),
      ...(url ? { url } : {}),
    });
  }
  return tasks;
}

function safeTasklistUrl(value: unknown): string | undefined {
  const url = usableTaskUrl(value);
  if (!url || RAW_ID_IN_TEXT.test(url)) return undefined;
  return url;
}

export function usableTaskUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 500) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:") return undefined;
    const host = url.hostname.toLowerCase();
    const allowed =
      host === "applink.feishu.cn" ||
      host === "applink.larksuite.com" ||
      host.endsWith(".feishu.cn") ||
      host.endsWith(".larksuite.com");
    if (!allowed) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

export function formatTaskTime(value: unknown): string | undefined {
  const stamp =
    typeof value === "string" || typeof value === "number"
      ? String(value)
      : readPlain(readObject(value).timestamp, 32);
  if (!stamp || stamp === "0") return undefined;
  if (!/^[0-9]{11,16}$/.test(stamp)) return undefined;
  const ms = Number(stamp);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

function clipPublicName(value: string): string | undefined {
  const trimmed = value.trim().replace(/\s+/g, " ");
  if (!trimmed || trimmed.length > 80) return trimmed ? trimmed.slice(0, 80) : undefined;
  if (RAW_ID_PREFIX.test(trimmed) || trimmed.includes("cli_")) return undefined;
  return trimmed;
}
