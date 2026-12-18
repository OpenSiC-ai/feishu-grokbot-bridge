import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import type { RelayConfig } from "../config";
import { isAttachmentGuid, isCommentId, isTaskGuid, safePageToken } from "../feishu/task-api";
import { resolveDirectSendCaller } from "../http/auth";
import type { RelayOrchestrator } from "../relay/orchestrator";
import { forbiddenDirectCallerFields } from "../relay/direct-target";

const BEARER = {
  mcp_bearer: {
    type: "string",
    description:
      "本绑定自己的 MCP Bearer。只填自己的钥匙，不要复述，不要填别人的，不要加 Bearer 前缀。省略时沿用请求头里已通过鉴权的钥匙。填了但无效则这次失败，不会改用请求头里的钥匙。",
  },
} as const;

const TASK_GUID = {
  task_guid: {
    type: "string",
    description: "飞书任务 GUID。不要填 open_id、chat_id、user_id 或消息 id。",
  },
} as const;

type ToolError = {
  ok: false;
  error:
    | "unexpected_recipient_field"
    | "unexpected_field"
    | "invalid_mcp_bearer"
    | "invalid_task_args"
    | "feishu_task_target_invalid"
    | "feishu_task_comment_invalid"
    | "feishu_task_attachment_invalid";
};

const ATTACHMENT_GUID = {
  attachment_guid: {
    type: "string",
    description: "飞书任务附件 GUID。不要填 open_id、chat_id、user_id、task_guid 或消息 id。",
  },
} as const;

export function readTaskGetArgs(
  raw: Record<string, unknown> | undefined
): { ok: true; taskGuid: string; mcpBearer?: unknown } | ToolError {
  const gate = gateTaskArgs(raw, ["task_guid", "mcp_bearer"]);
  if (!gate.ok) return gate;
  const taskGuid = readGuid(raw?.task_guid);
  if (!taskGuid) return { ok: false, error: "feishu_task_target_invalid" };
  return { ok: true, taskGuid, mcpBearer: bearer(raw) };
}

export function readTaskListCommentsArgs(
  raw: Record<string, unknown> | undefined
): { ok: true; taskGuid: string; pageSize?: number; mcpBearer?: unknown } | ToolError {
  const gate = gateTaskArgs(raw, ["task_guid", "page_size", "mcp_bearer"]);
  if (!gate.ok) return gate;
  const taskGuid = readGuid(raw?.task_guid);
  if (!taskGuid) return { ok: false, error: "feishu_task_target_invalid" };
  if (raw && Object.prototype.hasOwnProperty.call(raw, "page_size")) {
    const pageSize = raw.page_size;
    if (typeof pageSize !== "number" || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50) {
      return { ok: false, error: "invalid_task_args" };
    }
    return { ok: true, taskGuid, pageSize, mcpBearer: bearer(raw) };
  }
  return { ok: true, taskGuid, mcpBearer: bearer(raw) };
}

export function readTaskListAttachmentsArgs(
  raw: Record<string, unknown> | undefined
): { ok: true; taskGuid: string; pageSize?: number; mcpBearer?: unknown } | ToolError {
  const gate = gateTaskArgs(raw, ["task_guid", "page_size", "mcp_bearer"]);
  if (!gate.ok) return gate;
  const taskGuid = readGuid(raw?.task_guid);
  if (!taskGuid) return { ok: false, error: "feishu_task_target_invalid" };
  if (raw && Object.prototype.hasOwnProperty.call(raw, "page_size")) {
    const pageSize = raw.page_size;
    if (typeof pageSize !== "number" || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50) {
      return { ok: false, error: "invalid_task_args" };
    }
    return { ok: true, taskGuid, pageSize, mcpBearer: bearer(raw) };
  }
  return { ok: true, taskGuid, mcpBearer: bearer(raw) };
}

export function readTaskGetAttachmentArgs(
  raw: Record<string, unknown> | undefined
): { ok: true; attachmentGuid: string; mcpBearer?: unknown } | ToolError {
  const gate = gateTaskArgs(raw, ["attachment_guid", "mcp_bearer"]);
  if (!gate.ok) return gate;
  const attachmentGuid = readAttachmentGuid(raw?.attachment_guid);
  if (!attachmentGuid) return { ok: false, error: "feishu_task_attachment_invalid" };
  return { ok: true, attachmentGuid, mcpBearer: bearer(raw) };
}

export function readTaskCommentArgs(
  raw: Record<string, unknown> | undefined
): { ok: true; taskGuid: string; text: string; replyToCommentId?: string; mcpBearer?: unknown } | ToolError {
  const gate = gateTaskArgs(raw, ["task_guid", "text", "reply_to_comment_id", "mcp_bearer"]);
  if (!gate.ok) return gate;
  const taskGuid = readGuid(raw?.task_guid);
  if (!taskGuid) return { ok: false, error: "feishu_task_target_invalid" };
  if (typeof raw?.text !== "string") return { ok: false, error: "invalid_task_args" };
  if (raw && Object.prototype.hasOwnProperty.call(raw, "reply_to_comment_id")) {
    if (typeof raw.reply_to_comment_id !== "string" || !isCommentId(raw.reply_to_comment_id)) {
      return { ok: false, error: "feishu_task_comment_invalid" };
    }
    return { ok: true, taskGuid, text: raw.text, replyToCommentId: raw.reply_to_comment_id, mcpBearer: bearer(raw) };
  }
  return { ok: true, taskGuid, text: raw.text, mcpBearer: bearer(raw) };
}

export function readTaskCompleteArgs(
  raw: Record<string, unknown> | undefined
): { ok: true; taskGuid: string; completed: boolean; mcpBearer?: unknown } | ToolError {
  const gate = gateTaskArgs(raw, ["task_guid", "completed", "mcp_bearer"]);
  if (!gate.ok) return gate;
  const taskGuid = readGuid(raw?.task_guid);
  if (!taskGuid) return { ok: false, error: "feishu_task_target_invalid" };
  if (typeof raw?.completed !== "boolean") return { ok: false, error: "invalid_task_args" };
  return { ok: true, taskGuid, completed: raw.completed, mcpBearer: bearer(raw) };
}

export function readTaskUpdateArgs(raw: Record<string, unknown> | undefined):
  | {
      ok: true;
      taskGuid: string;
      summary?: string;
      description?: string;
      agentTaskStatus?: string;
      agentTaskProgress?: string;
      mcpBearer?: unknown;
    }
  | ToolError {
  const gate = gateTaskArgs(raw, [
    "task_guid",
    "summary",
    "description",
    "agent_task_status",
    "agent_task_progress",
    "mcp_bearer",
  ]);
  if (!gate.ok) return gate;
  const taskGuid = readGuid(raw?.task_guid);
  if (!taskGuid) return { ok: false, error: "feishu_task_target_invalid" };
  const summary = optionalString(raw, "summary");
  const description = optionalString(raw, "description");
  const agentTaskStatus = optionalString(raw, "agent_task_status");
  const agentTaskProgress = optionalString(raw, "agent_task_progress");
  if (
    summary === "invalid" ||
    description === "invalid" ||
    agentTaskStatus === "invalid" ||
    agentTaskProgress === "invalid"
  ) {
    return { ok: false, error: "invalid_task_args" };
  }
  if (summary === undefined && description === undefined && agentTaskStatus === undefined && agentTaskProgress === undefined) {
    return { ok: false, error: "invalid_task_args" };
  }
  return {
    ok: true,
    taskGuid,
    ...(summary !== undefined ? { summary } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(agentTaskStatus !== undefined ? { agentTaskStatus } : {}),
    ...(agentTaskProgress !== undefined ? { agentTaskProgress } : {}),
    mcpBearer: bearer(raw),
  };
}

export function readTaskAppendStepsArgs(raw: Record<string, unknown> | undefined):
  | {
      ok: true;
      taskGuid: string;
      steps: Array<{ content: string; quote?: string; timestamp?: string }>;
      idempotentKey?: string;
      mcpBearer?: unknown;
    }
  | ToolError {
  const gate = gateTaskArgs(raw, ["task_guid", "steps", "idempotent_key", "mcp_bearer"]);
  if (!gate.ok) return gate;
  const taskGuid = readGuid(raw?.task_guid);
  if (!taskGuid) return { ok: false, error: "feishu_task_target_invalid" };
  if (!Array.isArray(raw?.steps) || raw.steps.length < 1 || raw.steps.length > 20) {
    return { ok: false, error: "invalid_task_args" };
  }
  const steps: Array<{ content: string; quote?: string; timestamp?: string }> = [];
  for (const item of raw.steps) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, error: "invalid_task_args" };
    const step = item as Record<string, unknown>;
    const keys = Object.keys(step);
    if (keys.some((key) => key !== "content" && key !== "quote" && key !== "timestamp")) {
      return { ok: false, error: "unexpected_field" };
    }
    if (typeof step.content !== "string" || !step.content.trim()) return { ok: false, error: "invalid_task_args" };
    if (step.quote !== undefined && typeof step.quote !== "string") return { ok: false, error: "invalid_task_args" };
    if (step.timestamp !== undefined && (typeof step.timestamp !== "string" || !/^[0-9]{1,16}$/.test(step.timestamp))) {
      return { ok: false, error: "invalid_task_args" };
    }
    steps.push({
      content: step.content,
      ...(typeof step.quote === "string" ? { quote: step.quote } : {}),
      ...(typeof step.timestamp === "string" ? { timestamp: step.timestamp } : {}),
    });
  }
  if (raw && Object.prototype.hasOwnProperty.call(raw, "idempotent_key")) {
    if (typeof raw.idempotent_key !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(raw.idempotent_key)) {
      return { ok: false, error: "invalid_task_args" };
    }
    return { ok: true, taskGuid, steps, idempotentKey: raw.idempotent_key, mcpBearer: bearer(raw) };
  }
  return { ok: true, taskGuid, steps, mcpBearer: bearer(raw) };
}

export function readTasklistListArgs(
  raw: Record<string, unknown> | undefined
): { ok: true; pageSize?: number; pageToken?: string; mcpBearer?: unknown } | ToolError {
  const gate = gateTaskArgs(raw, ["page_size", "page_token", "mcp_bearer"]);
  if (!gate.ok) return gate;
  const page = readPageArgs(raw);
  if (!page.ok) return page;
  return {
    ok: true,
    ...(page.pageSize !== undefined ? { pageSize: page.pageSize } : {}),
    ...(page.pageToken ? { pageToken: page.pageToken } : {}),
    mcpBearer: bearer(raw),
  };
}

export function readTasklistTasksArgs(
  raw: Record<string, unknown> | undefined
): { ok: true; tasklistGuid: string; completed?: boolean; pageSize?: number; pageToken?: string; mcpBearer?: unknown } | ToolError {
  const gate = gateTaskArgs(raw, ["tasklist_guid", "completed", "page_size", "page_token", "mcp_bearer"]);
  if (!gate.ok) return gate;
  const tasklistGuid = readGuid(raw?.tasklist_guid);
  if (!tasklistGuid) return { ok: false, error: "feishu_task_target_invalid" };
  if (raw && Object.prototype.hasOwnProperty.call(raw, "completed") && typeof raw.completed !== "boolean") {
    return { ok: false, error: "invalid_task_args" };
  }
  const page = readPageArgs(raw);
  if (!page.ok) return page;
  return {
    ok: true,
    tasklistGuid,
    ...(typeof raw?.completed === "boolean" ? { completed: raw.completed } : {}),
    ...(page.pageSize !== undefined ? { pageSize: page.pageSize } : {}),
    ...(page.pageToken ? { pageToken: page.pageToken } : {}),
    mcpBearer: bearer(raw),
  };
}

export function readTaskSetupArgs(
  raw: Record<string, unknown> | undefined
): { ok: true; mcpBearer?: unknown } | ToolError {
  const gate = gateTaskArgs(raw, ["mcp_bearer"]);
  if (!gate.ok) return gate;
  return { ok: true, mcpBearer: bearer(raw) };
}

export function registerFeishuTaskTools(
  server: McpServer,
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig
): void {
  server.registerTool(
    "feishu_task_get",
    {
      description:
        "按 task_guid 读取当前绑定的飞书应用可见的任务。返回标题、描述、是否完成、开始与截止时间、任务链接，以及智能体状态和进度。不返回 open_id、成员 id 或密钥。认人与 feishu_send_direct 相同：在 mcp_bearer 里填本绑定自己的 MCP Bearer，不要加 Bearer 前缀。省略时沿用请求头。填了但无效则失败关闭，不回显钥匙。出站关闭时不会访问飞书。",
      inputSchema: fromJsonSchema<{ task_guid: string; mcp_bearer?: string }>({
        type: "object",
        additionalProperties: false,
        properties: { ...TASK_GUID, ...BEARER },
        required: ["task_guid"],
      }),
    },
    async (raw) => toolResult(await callGet(orchestrator, callerBindingId, config, raw as Record<string, unknown>))
  );

  server.registerTool(
    "feishu_task_list_comments",
    {
      description:
        "按 task_guid 列出该任务最近的评论。page_size 省略时为 20，最大 50。返回评论 id、正文、显示名和创建时间。作者是本应用时显示名为「本应用」。不返回 open_id。认人与 feishu_send_direct 相同，用 mcp_bearer。出站关闭时不会访问飞书。",
      inputSchema: fromJsonSchema<{ task_guid: string; page_size?: number; mcp_bearer?: string }>({
        type: "object",
        additionalProperties: false,
        properties: {
          ...TASK_GUID,
          page_size: { type: "number", description: "1 到 50。省略为 20。" },
          ...BEARER,
        },
        required: ["task_guid"],
      }),
    },
    async (raw) => toolResult(await callList(orchestrator, callerBindingId, config, raw as Record<string, unknown>))
  );

  server.registerTool(
    "feishu_task_list_attachments",
    {
      description:
        "按 task_guid 列出该任务的附件。page_size 省略时为 20，最大 50。返回 guid、文件名、大小、临时下载 url 和 uploaded_at。临时下载链接约 3 分钟有效，最多下载约 3 次。过期后用 feishu_task_get_attachment 换新链接。不返回 open_id 或上传者 id。认人与 feishu_send_direct 相同，用 mcp_bearer。出站关闭时不会访问飞书。",
      inputSchema: fromJsonSchema<{ task_guid: string; page_size?: number; mcp_bearer?: string }>({
        type: "object",
        additionalProperties: false,
        properties: {
          ...TASK_GUID,
          page_size: { type: "number", description: "1 到 50。省略为 20。" },
          ...BEARER,
        },
        required: ["task_guid"],
      }),
    },
    async (raw) =>
      toolResult(await callListAttachments(orchestrator, callerBindingId, config, raw as Record<string, unknown>))
  );

  server.registerTool(
    "feishu_task_get_attachment",
    {
      description:
        "按 attachment_guid 读取一个任务附件，并换取新的临时下载 url。临时链接约 3 分钟有效，最多下载约 3 次。不要传 open_id、chat_id 或 task_guid。不返回 open_id 或上传者 id。认人与 feishu_send_direct 相同，用 mcp_bearer。出站关闭时不会访问飞书。",
      inputSchema: fromJsonSchema<{ attachment_guid: string; mcp_bearer?: string }>({
        type: "object",
        additionalProperties: false,
        properties: { ...ATTACHMENT_GUID, ...BEARER },
        required: ["attachment_guid"],
      }),
    },
    async (raw) =>
      toolResult(await callGetAttachment(orchestrator, callerBindingId, config, raw as Record<string, unknown>))
  );

  server.registerTool(
    "feishu_task_comment",
    {
      description:
        "按 task_guid 给任务发一条评论。可选 reply_to_comment_id 回复某一条评论。不要传 open_id。认人与 feishu_send_direct 相同，用 mcp_bearer。不要把绑定验证码写进评论。出站关闭时不会访问飞书。若只是回复当前这次任务唤醒，优先用 feishu_send_reply。",
      inputSchema: fromJsonSchema<{
        task_guid: string;
        text: string;
        reply_to_comment_id?: string;
        mcp_bearer?: string;
      }>({
        type: "object",
        additionalProperties: false,
        properties: {
          ...TASK_GUID,
          text: { type: "string", description: "评论正文。不要写入绑定验证码。" },
          reply_to_comment_id: { type: "string", description: "可选。要回复的评论 id。" },
          ...BEARER,
        },
        required: ["task_guid", "text"],
      }),
    },
    async (raw) => toolResult(await callComment(orchestrator, callerBindingId, config, raw as Record<string, unknown>))
  );

  server.registerTool(
    "feishu_task_complete",
    {
      description:
        "按 task_guid 把任务标为完成或重新打开。completed 为 true 时写入当前毫秒时间戳，为 false 时写入 0。认人与 feishu_send_direct 相同，用 mcp_bearer。出站关闭时不会访问飞书。",
      inputSchema: fromJsonSchema<{ task_guid: string; completed: boolean; mcp_bearer?: string }>({
        type: "object",
        additionalProperties: false,
        properties: {
          ...TASK_GUID,
          completed: { type: "boolean", description: "true 完成，false 重新打开。" },
          ...BEARER,
        },
        required: ["task_guid", "completed"],
      }),
    },
    async (raw) => toolResult(await callComplete(orchestrator, callerBindingId, config, raw as Record<string, unknown>))
  );

  server.registerTool(
    "feishu_task_update",
    {
      description:
        "按 task_guid 更新任务的标题 summary、描述 description、智能体状态 agent_task_status 或进度 agent_task_progress。只提交要改的字段。认人与 feishu_send_direct 相同，用 mcp_bearer。不能改成员或提醒。出站关闭时不会访问飞书。",
      inputSchema: fromJsonSchema<{
        task_guid: string;
        summary?: string;
        description?: string;
        agent_task_status?: string;
        agent_task_progress?: string;
        mcp_bearer?: string;
      }>({
        type: "object",
        additionalProperties: false,
        properties: {
          ...TASK_GUID,
          summary: { type: "string" },
          description: { type: "string" },
          agent_task_status: { type: "string" },
          agent_task_progress: { type: "string" },
          ...BEARER,
        },
        required: ["task_guid"],
      }),
    },
    async (raw) => toolResult(await callUpdate(orchestrator, callerBindingId, config, raw as Record<string, unknown>))
  );

  server.registerTool(
    "feishu_task_append_steps",
    {
      description:
        "按 task_guid 追加智能体执行步骤。steps 每项含 content，可选 quote 和毫秒 timestamp。可选 idempotent_key 用于飞书侧幂等。认人与 feishu_send_direct 相同，用 mcp_bearer。不返回 open_id。出站关闭时不会访问飞书。",
      inputSchema: fromJsonSchema<{
        task_guid: string;
        steps: Array<{ content: string; quote?: string; timestamp?: string }>;
        idempotent_key?: string;
        mcp_bearer?: string;
      }>({
        type: "object",
        additionalProperties: false,
        properties: {
          ...TASK_GUID,
          steps: {
            type: "array",
            maxItems: 20,
            items: {
              type: "object",
              properties: {
                content: { type: "string" },
                quote: { type: "string" },
                timestamp: { type: "string" },
              },
              required: ["content"],
            },
          },
          idempotent_key: { type: "string" },
          ...BEARER,
        },
        required: ["task_guid", "steps"],
      }),
    },
    async (raw) => toolResult(await callSteps(orchestrator, callerBindingId, config, raw as Record<string, unknown>))
  );

  server.registerTool(
    "feishu_task_setup",
    {
      description:
        "用当前绑定的飞书应用依次注册任务智能体并订阅任务变更。发布应用、补齐任务权限和事件之后调用一次即可。重复调用是安全的。返回注册和订阅两步的结果，不返回 app id 或密钥。认人与 feishu_send_direct 相同，用 mcp_bearer。出站关闭时不会访问飞书。",
      inputSchema: fromJsonSchema<{ mcp_bearer?: string }>({
        type: "object",
        additionalProperties: false,
        properties: { ...BEARER },
      }),
    },
    async (raw) => toolResult(await callSetup(orchestrator, callerBindingId, config, raw as Record<string, unknown>))
  );

  server.registerTool(
    "feishu_tasklist_list",
    {
      description:
        "列出当前绑定的飞书应用有权限看到的任务清单。page_size 省略时为 20，最大 50。page_token 用来翻页。返回 guid、name、url 和是否还有下一页。不返回 open_id、成员或创建者。认人与 feishu_send_direct 相同，用 mcp_bearer。出站关闭时不会访问飞书。需要已发布的 task:tasklist:read。",
      inputSchema: fromJsonSchema<{ page_size?: number; page_token?: string; mcp_bearer?: string }>({
        type: "object",
        additionalProperties: false,
        properties: {
          page_size: { type: "number", description: "1 到 50。省略为 20。" },
          page_token: { type: "string", description: "上一页返回的 page_token。省略则从第一页开始。" },
          ...BEARER,
        },
      }),
    },
    async (raw) => toolResult(await callTasklists(orchestrator, callerBindingId, config, raw as Record<string, unknown>))
  );

  server.registerTool(
    "feishu_tasklist_list_tasks",
    {
      description:
        "按 tasklist_guid 列出该清单里的任务摘要。completed 省略时不按完成状态过滤；false 只看未完成，true 只看已完成。page_size 省略时为 20，最大 50。返回 task_guid、标题、是否完成、截止时间和链接。不返回 open_id 或成员。认人与 feishu_send_direct 相同，用 mcp_bearer。出站关闭时不会访问飞书。",
      inputSchema: fromJsonSchema<{
        tasklist_guid: string;
        completed?: boolean;
        page_size?: number;
        page_token?: string;
        mcp_bearer?: string;
      }>({
        type: "object",
        additionalProperties: false,
        properties: {
          tasklist_guid: { type: "string", description: "飞书任务清单 GUID。不要填 open_id、chat_id 或 task_guid。" },
          completed: { type: "boolean", description: "省略则不过滤。false 只看未完成，true 只看已完成。" },
          page_size: { type: "number", description: "1 到 50。省略为 20。" },
          page_token: { type: "string", description: "上一页返回的 page_token。" },
          ...BEARER,
        },
        required: ["tasklist_guid"],
      }),
    },
    async (raw) =>
      toolResult(await callTasklistTasks(orchestrator, callerBindingId, config, raw as Record<string, unknown>))
  );
}

function toolResult(result: { ok: boolean }): { content: Array<{ type: "text"; text: string }>; isError: boolean } {
  return { content: [{ type: "text", text: JSON.stringify(result) }], isError: !result.ok };
}

async function callGet(
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig,
  raw: Record<string, unknown> | undefined
) {
  const parsed = readTaskGetArgs(raw);
  if (!parsed.ok) return parsed;
  const identity = resolveDirectSendCaller({ headerBindingId: callerBindingId, bodyBearer: parsed.mcpBearer, config });
  if (!identity.ok) return { ok: false as const, error: identity.error };
  return orchestrator.getFeishuTask({ bindingId: identity.bindingId, taskGuid: parsed.taskGuid });
}

async function callList(
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig,
  raw: Record<string, unknown> | undefined
) {
  const parsed = readTaskListCommentsArgs(raw);
  if (!parsed.ok) return parsed;
  const identity = resolveDirectSendCaller({ headerBindingId: callerBindingId, bodyBearer: parsed.mcpBearer, config });
  if (!identity.ok) return { ok: false as const, error: identity.error };
  return orchestrator.listFeishuTaskComments({
    bindingId: identity.bindingId,
    taskGuid: parsed.taskGuid,
    pageSize: parsed.pageSize,
  });
}

async function callListAttachments(
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig,
  raw: Record<string, unknown> | undefined
) {
  const parsed = readTaskListAttachmentsArgs(raw);
  if (!parsed.ok) return parsed;
  const identity = resolveDirectSendCaller({ headerBindingId: callerBindingId, bodyBearer: parsed.mcpBearer, config });
  if (!identity.ok) return { ok: false as const, error: identity.error };
  return orchestrator.listFeishuTaskAttachments({
    bindingId: identity.bindingId,
    taskGuid: parsed.taskGuid,
    pageSize: parsed.pageSize,
  });
}

async function callGetAttachment(
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig,
  raw: Record<string, unknown> | undefined
) {
  const parsed = readTaskGetAttachmentArgs(raw);
  if (!parsed.ok) return parsed;
  const identity = resolveDirectSendCaller({ headerBindingId: callerBindingId, bodyBearer: parsed.mcpBearer, config });
  if (!identity.ok) return { ok: false as const, error: identity.error };
  return orchestrator.getFeishuTaskAttachment({
    bindingId: identity.bindingId,
    attachmentGuid: parsed.attachmentGuid,
  });
}

async function callComment(
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig,
  raw: Record<string, unknown> | undefined
) {
  const parsed = readTaskCommentArgs(raw);
  if (!parsed.ok) return parsed;
  const identity = resolveDirectSendCaller({ headerBindingId: callerBindingId, bodyBearer: parsed.mcpBearer, config });
  if (!identity.ok) return { ok: false as const, error: identity.error };
  return orchestrator.commentOnFeishuTask({
    bindingId: identity.bindingId,
    taskGuid: parsed.taskGuid,
    text: parsed.text,
    replyToCommentId: parsed.replyToCommentId,
  });
}

async function callComplete(
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig,
  raw: Record<string, unknown> | undefined
) {
  const parsed = readTaskCompleteArgs(raw);
  if (!parsed.ok) return parsed;
  const identity = resolveDirectSendCaller({ headerBindingId: callerBindingId, bodyBearer: parsed.mcpBearer, config });
  if (!identity.ok) return { ok: false as const, error: identity.error };
  return orchestrator.completeFeishuTask({
    bindingId: identity.bindingId,
    taskGuid: parsed.taskGuid,
    completed: parsed.completed,
  });
}

async function callUpdate(
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig,
  raw: Record<string, unknown> | undefined
) {
  const parsed = readTaskUpdateArgs(raw);
  if (!parsed.ok) return parsed;
  const identity = resolveDirectSendCaller({ headerBindingId: callerBindingId, bodyBearer: parsed.mcpBearer, config });
  if (!identity.ok) return { ok: false as const, error: identity.error };
  return orchestrator.updateFeishuTask({
    bindingId: identity.bindingId,
    taskGuid: parsed.taskGuid,
    summary: parsed.summary,
    description: parsed.description,
    agentTaskStatus: parsed.agentTaskStatus,
    agentTaskProgress: parsed.agentTaskProgress,
  });
}

async function callSteps(
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig,
  raw: Record<string, unknown> | undefined
) {
  const parsed = readTaskAppendStepsArgs(raw);
  if (!parsed.ok) return parsed;
  const identity = resolveDirectSendCaller({ headerBindingId: callerBindingId, bodyBearer: parsed.mcpBearer, config });
  if (!identity.ok) return { ok: false as const, error: identity.error };
  return orchestrator.appendFeishuTaskSteps({
    bindingId: identity.bindingId,
    taskGuid: parsed.taskGuid,
    steps: parsed.steps,
    idempotentKey: parsed.idempotentKey,
  });
}

async function callTasklists(
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig,
  raw: Record<string, unknown> | undefined
) {
  const parsed = readTasklistListArgs(raw);
  if (!parsed.ok) return parsed;
  const identity = resolveDirectSendCaller({ headerBindingId: callerBindingId, bodyBearer: parsed.mcpBearer, config });
  if (!identity.ok) return { ok: false as const, error: identity.error };
  return orchestrator.listFeishuTasklists({
    bindingId: identity.bindingId,
    pageSize: parsed.pageSize,
    pageToken: parsed.pageToken,
  });
}

async function callTasklistTasks(
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig,
  raw: Record<string, unknown> | undefined
) {
  const parsed = readTasklistTasksArgs(raw);
  if (!parsed.ok) return parsed;
  const identity = resolveDirectSendCaller({ headerBindingId: callerBindingId, bodyBearer: parsed.mcpBearer, config });
  if (!identity.ok) return { ok: false as const, error: identity.error };
  return orchestrator.listFeishuTasklistTasks({
    bindingId: identity.bindingId,
    tasklistGuid: parsed.tasklistGuid,
    completed: parsed.completed,
    pageSize: parsed.pageSize,
    pageToken: parsed.pageToken,
  });
}

async function callSetup(
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig,
  raw: Record<string, unknown> | undefined
) {
  const parsed = readTaskSetupArgs(raw);
  if (!parsed.ok) return parsed;
  const identity = resolveDirectSendCaller({ headerBindingId: callerBindingId, bodyBearer: parsed.mcpBearer, config });
  if (!identity.ok) return { ok: false as const, error: identity.error };
  return orchestrator.setupFeishuTaskAgent({ bindingId: identity.bindingId });
}

function gateTaskArgs(raw: Record<string, unknown> | undefined, allowed: string[]): { ok: true } | ToolError {
  if (forbiddenDirectCallerFields(raw).length) return { ok: false, error: "unexpected_recipient_field" };
  const keys = raw ? Object.keys(raw) : [];
  if (keys.some((key) => !allowed.includes(key))) return { ok: false, error: "unexpected_field" };
  return { ok: true };
}

function bearer(raw: Record<string, unknown> | undefined): unknown {
  if (!raw || !Object.prototype.hasOwnProperty.call(raw, "mcp_bearer")) return undefined;
  return raw.mcp_bearer;
}

function readPageArgs(
  raw: Record<string, unknown> | undefined
): { ok: true; pageSize?: number; pageToken?: string } | ToolError {
  let pageSize: number | undefined;
  if (raw && Object.prototype.hasOwnProperty.call(raw, "page_size")) {
    const value = raw.page_size;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 50) {
      return { ok: false, error: "invalid_task_args" };
    }
    pageSize = value;
  }
  let pageToken: string | undefined;
  if (raw && Object.prototype.hasOwnProperty.call(raw, "page_token")) {
    pageToken = safePageToken(raw.page_token);
    if (!pageToken) return { ok: false, error: "invalid_task_args" };
  }
  return { ok: true, ...(pageSize !== undefined ? { pageSize } : {}), ...(pageToken ? { pageToken } : {}) };
}

function readGuid(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return isTaskGuid(trimmed) ? trimmed : undefined;
}

function readAttachmentGuid(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return isAttachmentGuid(trimmed) ? trimmed : undefined;
}

function optionalString(raw: Record<string, unknown> | undefined, key: string): string | undefined | "invalid" {
  if (!raw || !Object.prototype.hasOwnProperty.call(raw, key)) return undefined;
  return typeof raw[key] === "string" ? raw[key] : "invalid";
}
