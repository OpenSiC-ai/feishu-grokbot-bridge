import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { RelayConfig } from "../src/config";
import { classifyTasklistChange, TASKLIST_PATROL_CRON } from "../src/feishu/tasklist-patrol";
import { readTasklistListArgs, readTasklistTasksArgs } from "../src/mcp/task-tools";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import { FEISHU_FIXTURE } from "./feishu-fixtures";

const SECRET = "vitest-app-secret-value";
const APP = FEISHU_FIXTURE.appId;
const BOT = FEISHU_FIXTURE.botOpenId;
const USER = FEISHU_FIXTURE.userOpenId;
const APP_B = "cli_vitestotherapp01";
const SECRET_B = "vitest-app-secret-other1";
const BINDING = FEISHU_FIXTURE.bindingId;
const BINDING_B = "pilot-wu-sichun";

const LIST_A = "a11aaaaa-1111-4111-8111-111111111111";
const LIST_B = "b22bbbbb-2222-4222-8222-222222222222";
const T_EDIT = "d44ddddd-4444-4444-8444-444444444444";
const T_DONE = "a77aaaaa-7777-4777-8777-777777777777";
const T_KEEP = "c33ccccc-3333-4333-8333-333333333333";
const T_NEW = "e55eeeee-5555-4555-8555-555555555555";
const T_SELF = "b88bbbbb-8888-4888-8888-888888888888";
const T_NOTE = "a55aaaaa-5555-4555-8555-555555555551";
const T_MCP = "c99ccccc-9999-4999-8999-999999999999";
const T_ASSIGN = "d00ddddd-0000-4000-8000-000000000000";
const T_HUMAN = "e11eeeee-1111-4111-8111-111111111112";
const T_BAD = "f22fffff-2222-4222-8222-222222222223";
const ATT = "a01de94d-68f8-4258-8b7e-3e7eb4740a2e";

type Member = { id: string; type: string; role: string; name: string };
type Comment = { id: string; content: string; created_at: string; creator: { id: string; type: string; name: string } };
type Rec = {
  summary: string;
  description: string;
  completedAt: string;
  due: string;
  updatedAt: string;
  members: Member[];
  comments: Comment[];
  attachments: number;
  detailStatus?: number;
};
type ListRec = { guid: string; name: string; url: string; taskGuids: string[] };
type World = { denyTasklists?: boolean; lists: ListRec[]; tasks: Record<string, Rec> };

const HUMAN: Member = { id: USER, type: "user", role: "assignee", name: "李四" };
const APP_ASSIGNEE: Member = { id: APP, type: "app", role: "assignee", name: "任务助手" };

function rec(summary: string, extra: Partial<Rec> = {}): Rec {
  return {
    summary,
    description: "说明",
    completedAt: "0",
    due: "1766100000000",
    updatedAt: "1766000000000",
    members: [HUMAN],
    comments: [
      {
        id: "1766050000001",
        content: "原评论",
        created_at: "1766050000000",
        creator: { id: USER, type: "user", name: "李四" },
      },
    ],
    attachments: 0,
    ...extra,
  };
}

function liveConfig(bindings = 1): RelayConfig {
  const first = {
    bindingId: BINDING,
    grokBotId: "3d97dad9-8a42-4cce-8c47-45d2bb72906d",
    grokWebhookUrl: "https://grok.example/routine",
    grokWebhookBearer: "whsec_vitest_only",
    feishuAppId: APP,
    feishuAppSecret: SECRET,
    feishuDomain: "https://open.feishu.cn",
    botOpenId: BOT,
  };
  const second = {
    bindingId: BINDING_B,
    grokBotId: "11111111-2222-4333-8444-555555555555",
    grokWebhookUrl: "https://grok.example/routine-b",
    grokWebhookBearer: "whsec_vitest_other",
    feishuAppId: APP_B,
    feishuAppSecret: SECRET_B,
    feishuDomain: "https://open.feishu.cn",
    botOpenId: "ou_vitestbotb",
  };
  return {
    masterDryRun: false,
    grokDispatchLive: true,
    feishuEgressLive: true,
    mcpHttpBearer: "test-mcp-bearer-secret-32chars",
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 7_200_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: null,
    bindings: bindings === 1 ? [first] : [first, second],
  };
}

function installWorld(worlds: Record<string, World>) {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const grokBodies: string[] = [];
  const appByToken = new Map<string, string>();
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = String(init?.body ?? "");
    calls.push({ url, method, body });
    if (url.includes("grok.example")) {
      grokBodies.push(body);
      return new Response("ok", { status: 200 });
    }
    if (url.includes("tenant_access_token")) {
      const parsed = JSON.parse(body) as { app_id?: string };
      const appId = parsed.app_id ?? "";
      const token = `t-${appId}`;
      appByToken.set(token, appId);
      return Response.json({ code: 0, tenant_access_token: token, expire: 7200 });
    }
    const headers = init?.headers as Record<string, string> | undefined;
    const appId = appByToken.get((headers?.Authorization ?? "").replace(/^Bearer /, "")) ?? "";
    const world = worlds[appId];
    if (!world) return Response.json({ code: 999, msg: "missing world" }, { status: 400 });
    if (world.denyTasklists && /\/task\/v2\/tasklists(\?|$)/.test(url)) {
      return Response.json({ code: 99991672, msg: "forbidden" }, { status: 403 });
    }
    const listTasks = url.match(/\/task\/v2\/tasklists\/([^/]+)\/tasks/);
    if (listTasks && method === "GET") {
      const list = world.lists.find((item) => item.guid === decodeURIComponent(listTasks[1] ?? ""));
      const completed = new URL(url).searchParams.get("completed");
      const items = (list?.taskGuids ?? [])
        .map((guid) => world.tasks[guid])
        .filter((task): task is Rec => Boolean(task))
        .filter((task) => {
          const done = task.completedAt !== "0";
          if (completed === "false") return !done;
          if (completed === "true") return done;
          return true;
        })
        .map((task) => taskPayload(task, guidOf(world, task)));
      return Response.json({ code: 0, data: { items, has_more: false } });
    }
    if (url.includes("/task/v2/tasklists") && method === "GET" && !url.includes("/tasks")) {
      return Response.json({
        code: 0,
        data: {
          items: world.lists.map((list) => ({
            guid: list.guid,
            name: list.name,
            url: list.url,
            creator: { id: USER, type: "user", role: "creator", name: "李四" },
            members: [{ id: USER, type: "user", role: "editor" }],
          })),
          has_more: false,
        },
      });
    }
    const detail = url.match(/\/task\/v2\/tasks\/([^/?]+)/);
    if (detail && method === "GET") {
      const guid = decodeURIComponent(detail[1] ?? "");
      const task = world.tasks[guid];
      if (!task) return Response.json({ code: 999, msg: "missing" }, { status: 404 });
      if (task.detailStatus) return Response.json({ code: 999, msg: "down" }, { status: task.detailStatus });
      return Response.json({ code: 0, data: { task: taskPayload(task, guid) } });
    }
    if (url.includes("/task/v2/comments") && method === "GET") {
      const resource = new URL(url).searchParams.get("resource_id") ?? "";
      const task = world.tasks[resource];
      return Response.json({ code: 0, data: { items: task?.comments ?? [] } });
    }
    if (url.includes("/task/v2/attachments") && method === "GET") {
      const resource = new URL(url).searchParams.get("resource_id") ?? "";
      const task = world.tasks[resource];
      const items = Array.from({ length: task?.attachments ?? 0 }, (_, index) => ({
        guid: index === 0 ? ATT : `a${index}1de94d-68f8-4258-8b7e-3e7eb4740a2e`,
        name: `附件${index}.txt`,
        size: 10 + index,
        uploaded_at: "1766050000000",
        uploader: { id: USER, type: "user" },
      }));
      return Response.json({ code: 0, data: { items } });
    }
    if (method === "PATCH" || method === "POST") return Response.json({ code: 0, data: { comment: { id: "1766050000099" } } });
    return Response.json({ code: 0, data: {} });
  });
  return { calls, grokBodies, fetchImpl };
}

function guidOf(world: World, task: Rec): string {
  const found = Object.entries(world.tasks).find(([, value]) => value === task);
  return found?.[0] ?? T_KEEP;
}

function taskPayload(task: Rec, guid: string) {
  return {
    guid,
    summary: task.summary,
    description: task.description,
    completed_at: task.completedAt,
    updated_at: task.updatedAt,
    due: { timestamp: task.due, is_all_day: false },
    url: `https://applink.feishu.cn/client/todo/task?guid=${guid}`,
    members: task.members,
    creator: { id: USER, type: "user", role: "creator", name: "李四" },
  };
}

function orch(config: RelayConfig, fetchImpl: typeof fetch, store = new MemoryRelayStore()) {
  return { store, orchestrator: new RelayOrchestrator({ config, store, fetchImpl, now: () => 1_766_000_000_000 }) };
}

describe("tasklist change classification", () => {
  const base = {
    summary: "标题",
    description: "说明",
    dueTimestamp: "1766100000000",
    completedAt: "0",
    latestCommentId: "1",
    attachmentCount: 0,
  };

  it("names summary, due, comment, and attachment diffs and ignores a self comment", () => {
    expect(classifyTasklistChange(undefined, base, false)).toEqual(["新增"]);
    expect(classifyTasklistChange(base, { ...base, summary: "新", dueTimestamp: "1766200000000" }, false)).toEqual(["内容更新"]);
    expect(classifyTasklistChange(base, { ...base, latestCommentId: "2" }, false)).toEqual(["新评论"]);
    expect(classifyTasklistChange(base, { ...base, latestCommentId: "2" }, true)).toEqual([]);
    expect(classifyTasklistChange(base, { ...base, attachmentCount: 2 }, false)).toEqual(["新附件"]);
    expect(classifyTasklistChange(base, { ...base, attachmentCount: 2 }, false).concat(
      classifyTasklistChange({ ...base, attachmentCount: -1 }, { ...base, attachmentCount: 2 }, false)
    )).toEqual(["新附件"]);
  });
});

describe("feishu tasklist tools", () => {
  it("rejects raw ids and bad pages before calling Feishu", () => {
    expect(readTasklistListArgs({ open_id: USER })).toEqual({ ok: false, error: "unexpected_recipient_field" });
    expect(readTasklistListArgs({ page_size: 0 })).toEqual({ ok: false, error: "invalid_task_args" });
    expect(readTasklistListArgs({ page_token: USER })).toEqual({ ok: false, error: "invalid_task_args" });
    expect(readTasklistTasksArgs({ tasklist_guid: USER })).toEqual({ ok: false, error: "feishu_task_target_invalid" });
    expect(readTasklistTasksArgs({ tasklist_guid: LIST_A, completed: "no" })).toEqual({
      ok: false,
      error: "invalid_task_args",
    });
  });

  it("returns tasklists and tasks without open_id, and forwards paging", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET" });
      if (url.includes("tenant_access_token")) {
        return Response.json({ code: 0, tenant_access_token: "t-list", expire: 7200 });
      }
      const parsed = new URL(url);
      if (url.includes(`/tasklists/${LIST_A}/tasks`)) {
        expect(parsed.searchParams.get("completed")).toBe("false");
        expect(parsed.searchParams.get("page_size")).toBe("2");
        expect(parsed.searchParams.get("page_token")).toBe("next-page");
        return Response.json({
          code: 0,
          data: {
            items: [
              {
                guid: T_KEEP,
                summary: `请 ${USER} 看`,
                completed_at: "0",
                due: { timestamp: "1766100000000" },
                url: `https://applink.feishu.cn/client/todo/task?guid=${T_KEEP}`,
                members: [{ id: USER, type: "user", role: "assignee" }],
              },
            ],
            has_more: false,
          },
        });
      }
      if (url.includes("/task/v2/tasklists")) {
        expect(parsed.searchParams.get("page_size")).toBe("2");
        expect(parsed.searchParams.get("page_token")).toBe("page-2");
        return Response.json({
          code: 0,
          data: {
            has_more: true,
            page_token: "page-3",
            items: [
              {
                guid: LIST_A,
                name: "需求池",
                url: "https://applink.feishu.cn/client/todo/task_list?guid=" + LIST_A,
                creator: { id: USER, type: "user" },
                owner: { id: USER, type: "user" },
              },
            ],
          },
        });
      }
      return Response.json({ code: 0, data: {} });
    });
    const { orchestrator } = orch(liveConfig(), fetchImpl);
    const lists = await orchestrator.listFeishuTasklists({ bindingId: BINDING, pageSize: 2, pageToken: "page-2" });
    expect(lists).toMatchObject({
      ok: true,
      has_more: true,
      page_token: "page-3",
      tasklists: [{ guid: LIST_A, name: "需求池" }],
    });
    expect(JSON.stringify(lists)).not.toContain(USER);
    expect(JSON.stringify(lists)).not.toContain("creator");
    const tasks = await orchestrator.listFeishuTasklistTasks({
      bindingId: BINDING,
      tasklistGuid: LIST_A,
      completed: false,
      pageSize: 2,
      pageToken: "next-page",
    });
    expect(tasks.ok).toBe(true);
    if (!tasks.ok) return;
    expect(tasks.tasks[0]?.task_guid).toBe(T_KEEP);
    expect(tasks.tasks[0]?.summary).not.toContain(USER);
    expect(tasks.tasks[0]?.summary).toContain("请");
    expect(JSON.stringify(tasks)).not.toContain(USER);
    expect(JSON.stringify(tasks)).not.toContain("members");
    expect(calls.some((call) => call.url.includes("tenant_access_token"))).toBe(true);
  });

  it("passes Feishu errors through and does not call Feishu when egress is off", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "t-err", expire: 7200 });
      return Response.json({ code: 999, msg: "bad", secret: SECRET }, { status: 400 });
    });
    const { orchestrator } = orch(liveConfig(), fetchImpl);
    const failed = await orchestrator.listFeishuTasklists({ bindingId: BINDING });
    expect(failed).toEqual({ ok: false, error: "feishu_api_error" });
    expect(JSON.stringify(failed)).not.toContain(SECRET);
    expect(JSON.stringify(failed)).not.toContain(USER);
    const denied = await orchestrator.listFeishuTasklistTasks({ bindingId: BINDING, tasklistGuid: USER });
    expect(denied).toEqual({ ok: false, error: "feishu_task_target_invalid" });
    const off = liveConfig();
    off.masterDryRun = true;
    off.feishuEgressLive = false;
    const quiet = new RelayOrchestrator({ config: off, store: new MemoryRelayStore(), fetchImpl });
    const before = calls.length;
    const skipped = await quiet.listFeishuTasklists({ bindingId: BINDING });
    expect(skipped).toEqual({ ok: false, dryRun: true, error: "feishu_egress_disabled" });
    expect(calls).toHaveLength(before);
  });
});

describe("tasklist patrol", () => {
  function baseWorld(): World {
    return {
      lists: [
        {
          guid: LIST_A,
          name: "需求池",
          url: `https://applink.feishu.cn/client/todo/task_list?guid=${LIST_A}`,
          taskGuids: [T_EDIT, T_DONE, T_KEEP],
        },
        {
          guid: LIST_B,
          name: "缺陷",
          url: `https://applink.feishu.cn/client/todo/task_list?guid=${LIST_B}`,
          taskGuids: [],
        },
      ],
      tasks: {
        [T_EDIT]: rec("写周报"),
        [T_DONE]: rec("收尾"),
        [T_KEEP]: rec("保持不动"),
      },
    };
  }

  it("baselines a new list without pushing, then stays quiet when nothing changed", async () => {
    const world = baseWorld();
    const { grokBodies, fetchImpl } = installWorld({ [APP]: world });
    const { store, orchestrator } = orch(liveConfig(), fetchImpl);
    const first = await orchestrator.patrolFeishuTasklists();
    expect(first).toMatchObject({ ok: true, pushed: 0 });
    expect(grokBodies).toHaveLength(0);
    const rows = await store.listTaskPatrolSnapshots(BINDING);
    expect(rows.some((row) => row.taskGuid === T_EDIT && row.presence === "listed")).toBe(true);
    expect(rows.some((row) => row.tasklistGuid === LIST_B && row.presence === "marker")).toBe(true);
    world.tasks[T_KEEP]!.updatedAt = "1766000001111";
    const second = await orchestrator.patrolFeishuTasklists();
    expect(second.pushed).toBe(0);
    expect(grokBodies).toHaveLength(0);
  });

  it("merges new, edited, commented, attached, and completed tasks into one webhook", async () => {
    const world = baseWorld();
    const { grokBodies, fetchImpl } = installWorld({ [APP]: world });
    const { orchestrator } = orch(liveConfig(), fetchImpl);
    await orchestrator.patrolFeishuTasklists();
    world.tasks[T_EDIT]!.summary = `请 ${USER} 改标题`;
    world.tasks[T_EDIT]!.due = "1766200000000";
    world.tasks[T_EDIT]!.updatedAt = "1766000002222";
    world.tasks[T_EDIT]!.attachments = 1;
    world.tasks[T_EDIT]!.comments = [
      ...world.tasks[T_EDIT]!.comments,
      {
        id: "1766050000008",
        content: "补了一句",
        created_at: "1766050000008",
        creator: { id: USER, type: "user", name: "李四" },
      },
    ];
    world.tasks[T_DONE]!.completedAt = "1766300000000";
    world.tasks[T_NEW] = rec("新缺陷");
    world.lists[1]!.taskGuids = [T_NEW];
    const report = await orchestrator.patrolFeishuTasklists();
    expect(report.pushed).toBe(1);
    expect(grokBodies).toHaveLength(1);
    const body = JSON.parse(grokBodies[0] ?? "{}") as {
      event: string;
      binding_id: string;
      skip_if_no_reply: string;
      feishu: { app_id: string };
      tasklists: Array<{ tasklist_guid: string; name: string; changes: Array<{ task_guid: string; summary: string; change_types: string[] }> }>;
      message: { text: string };
    };
    expect(body.event).toBe("feishu.tasklist_patrol");
    expect(body.binding_id).toBe(BINDING);
    expect(body.feishu.app_id).toBe(APP);
    expect(body.skip_if_no_reply).toContain("feishu_task_comment");
    expect(JSON.stringify(body)).not.toContain(USER);
    expect(JSON.stringify(body)).not.toContain(BOT);
    expect(JSON.stringify(body)).not.toContain("from_whom");
    const edit = body.tasklists.find((list) => list.tasklist_guid === LIST_A)?.changes.find((change) => change.task_guid === T_EDIT);
    expect(edit?.change_types).toEqual(["内容更新", "新评论", "新附件"]);
    expect(edit?.summary).not.toContain(USER);
    expect(edit?.summary).toContain("改标题");
    const done = body.tasklists.find((list) => list.tasklist_guid === LIST_A)?.changes.find((change) => change.task_guid === T_DONE);
    expect(done?.change_types).toEqual(["已完成"]);
    const added = body.tasklists.find((list) => list.tasklist_guid === LIST_B)?.changes ?? [];
    expect(added.map((change) => change.task_guid)).toEqual([T_NEW]);
    expect(added[0]?.change_types).toEqual(["新增"]);
    expect(JSON.stringify(body)).not.toContain(T_KEEP);
    expect(body.message.text).toContain("需求池");
    expect(body.message.text).toContain("缺陷");
  });

  it("does not wake on a self comment, an MCP write, or a task this bot already owns", async () => {
    const world: World = {
      lists: [
        {
          guid: LIST_A,
          name: "需求池",
          url: `https://applink.feishu.cn/client/todo/task_list?guid=${LIST_A}`,
          taskGuids: [T_SELF, T_NOTE, T_MCP, T_ASSIGN, T_HUMAN],
        },
      ],
      tasks: {
        [T_SELF]: rec("自己的评论"),
        [T_NOTE]: rec("待评论刷新"),
        [T_MCP]: rec("待机器人改"),
        [T_ASSIGN]: rec("负责人任务", { members: [APP_ASSIGNEE, HUMAN] }),
        [T_HUMAN]: rec("同事的任务"),
      },
    };
    const { grokBodies, fetchImpl } = installWorld({ [APP]: world });
    const { store, orchestrator } = orch(liveConfig(), fetchImpl);
    await orchestrator.patrolFeishuTasklists();
    expect(grokBodies).toHaveLength(0);
    world.tasks[T_SELF]!.comments = [
      {
        id: "1766050000009",
        content: "机器人刚说的",
        created_at: "1766050000009",
        creator: { id: APP, type: "app", name: "任务助手" },
      },
    ];
    world.tasks[T_NOTE]!.comments = [
      {
        id: "1766050000099",
        content: "经 MCP 写入",
        created_at: "1766050000099",
        creator: { id: USER, type: "user", name: "李四" },
      },
    ];
    const commented = await orchestrator.commentOnFeishuTask({
      bindingId: BINDING,
      taskGuid: T_NOTE,
      text: "经 MCP 写入",
    });
    expect(commented).toMatchObject({ ok: true, commentId: "1766050000099" });
    world.tasks[T_MCP]!.summary = "机器人改的";
    const updated = await orchestrator.updateFeishuTask({ bindingId: BINDING, taskGuid: T_MCP, summary: "机器人改的" });
    expect(updated).toEqual({ ok: true });
    world.tasks[T_ASSIGN]!.summary = "负责人自己改";
    world.tasks[T_HUMAN]!.summary = "同事改了标题";
    await orchestrator.patrolFeishuTasklists();
    expect(grokBodies).toHaveLength(1);
    const body = JSON.parse(grokBodies[0] ?? "{}") as {
      tasklists: Array<{ changes: Array<{ task_guid: string; change_types: string[] }> }>;
    };
    const guids = body.tasklists.flatMap((list) => list.changes.map((change) => change.task_guid));
    expect(guids).toEqual([T_HUMAN]);
    expect(body.tasklists[0]?.changes[0]?.change_types).toEqual(["内容更新"]);
    const assignee = await store.getTaskPatrolSnapshot(BINDING, T_ASSIGN);
    expect(assignee?.summary).toBe("负责人自己改");
    const self = await store.getTaskPatrolSnapshot(BINDING, T_SELF);
    expect(self?.latestCommentId).toBe("1766050000009");
  });

  it("skips a bot that lacks tasklist read and still pushes the other bot", async () => {
    const blocked: World = { denyTasklists: true, lists: [], tasks: {} };
    const visible: World = {
      lists: [
        {
          guid: LIST_B,
          name: "乙清单",
          url: `https://applink.feishu.cn/client/todo/task_list?guid=${LIST_B}`,
          taskGuids: [T_KEEP],
        },
      ],
      tasks: { [T_KEEP]: rec("乙的任务") },
    };
    const { grokBodies, fetchImpl } = installWorld({ [APP]: blocked, [APP_B]: visible });
    const { orchestrator } = orch(liveConfig(2), fetchImpl);
    const first = await orchestrator.patrolFeishuTasklists();
    expect(first.ok).toBe(true);
    expect(grokBodies).toHaveLength(0);
    visible.tasks[T_NEW] = rec("乙的新任务");
    visible.lists[0]!.taskGuids.push(T_NEW);
    const second = await orchestrator.patrolFeishuTasklists();
    expect(second.pushed).toBe(1);
    expect(grokBodies).toHaveLength(1);
    const body = JSON.parse(grokBodies[0] ?? "{}") as { binding_id: string; tasklists: Array<{ changes: Array<{ task_guid: string }> }> };
    expect(body.binding_id).toBe(BINDING_B);
    expect(body.tasklists.flatMap((list) => list.changes.map((change) => change.task_guid))).toEqual([T_NEW]);
  });

  it("keeps going when one task detail fails", async () => {
    const world: World = {
      lists: [
        {
          guid: LIST_A,
          name: "需求池",
          url: `https://applink.feishu.cn/client/todo/task_list?guid=${LIST_A}`,
          taskGuids: [T_BAD, T_HUMAN],
        },
      ],
      tasks: {
        [T_BAD]: rec("会失败"),
        [T_HUMAN]: rec("还能读"),
      },
    };
    const { grokBodies, fetchImpl } = installWorld({ [APP]: world });
    const { orchestrator } = orch(liveConfig(), fetchImpl);
    await orchestrator.patrolFeishuTasklists();
    world.tasks[T_BAD]!.detailStatus = 500;
    world.tasks[T_BAD]!.summary = "失败的变更";
    world.tasks[T_HUMAN]!.summary = "成功的变更";
    await orchestrator.patrolFeishuTasklists();
    expect(grokBodies).toHaveLength(1);
    const raw = grokBodies[0] ?? "";
    expect(raw).toContain(T_HUMAN);
    expect(raw).not.toContain(T_BAD);
  });

  it("does not call Feishu while egress is off, and does not call Grok while dispatch is off", async () => {
    const world = baseWorld();
    const dryCalls: string[] = [];
    const dryFetch = vi.fn(async (input: RequestInfo | URL) => {
      dryCalls.push(String(input));
      return Response.json({ code: 0, data: {} });
    });
    const dry = liveConfig();
    dry.masterDryRun = true;
    dry.feishuEgressLive = false;
    dry.grokDispatchLive = false;
    const quiet = new RelayOrchestrator({ config: dry, store: new MemoryRelayStore(), fetchImpl: dryFetch });
    expect(await quiet.patrolFeishuTasklists()).toMatchObject({ pushed: 0, skipped: "feishu_egress_disabled" });
    expect(dryCalls).toHaveLength(0);

    const held = liveConfig();
    held.grokDispatchLive = false;
    const { calls, fetchImpl } = installWorld({ [APP]: world });
    const { orchestrator } = orch(held, fetchImpl);
    await orchestrator.patrolFeishuTasklists();
    world.tasks[T_KEEP]!.summary = "开关关掉时的变更";
    await orchestrator.patrolFeishuTasklists();
    expect(calls.some((call) => call.url.includes("grok.example"))).toBe(false);
    held.grokDispatchLive = true;
    await orchestrator.patrolFeishuTasklists();
    expect(calls.some((call) => call.url.includes("grok.example"))).toBe(false);
  });

  it("declares the hourly cron beside the minute cron and runs patrol only on that cron", () => {
    const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    const pilot = readFileSync(new URL("../wrangler.pilot-deploy.toml", import.meta.url), "utf8");
    const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    const sql = readFileSync(new URL("../migrations/0012_tasklist_patrol_snapshot.sql", import.meta.url), "utf8");
    expect(TASKLIST_PATROL_CRON).toBe("0 * * * *");
    expect(toml).toContain('"* * * * *"');
    expect(toml).toContain('"0 * * * *"');
    expect(pilot).toContain('"0 * * * *"');
    expect(index).toContain("controller.cron === TASKLIST_PATROL_CRON");
    expect(index).toContain("patrolFeishuTasklists");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS tasklist_patrol_snapshot");
    expect(sql).toContain("PRIMARY KEY (binding_id, task_guid)");
    expect(sql).not.toContain("DROP ");
  });
});
