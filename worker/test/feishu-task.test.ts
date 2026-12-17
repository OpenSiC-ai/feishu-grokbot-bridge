import { describe, expect, it, vi } from "vitest";
import type { RelayConfig } from "../src/config";
import { resolveDirectSendCaller } from "../src/http/auth";
import { handleFeishuEventsRequest } from "../src/feishu/ingress";
import {
  readTaskAppendStepsArgs,
  readTaskCommentArgs,
  readTaskCompleteArgs,
  readTaskGetArgs,
  readTaskListCommentsArgs,
  readTaskSetupArgs,
  readTaskUpdateArgs,
} from "../src/mcp/task-tools";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import { FEISHU_FIXTURE, messagePlaintext, signedEncryptedBody } from "./feishu-fixtures";

const SECRET = "vitest-app-secret-value";
const TOKEN = "t-vitest-token";
const GUID = "2451a8fb-024e-4f92-9843-2b27e31a7881";
const EVENT = "5e3702a84e847582be8db7fb73283c02";
const USER = FEISHU_FIXTURE.userOpenId;
const APP = FEISHU_FIXTURE.appId;
const BOT = FEISHU_FIXTURE.botOpenId;

function liveConfig(): RelayConfig {
  return {
    masterDryRun: false,
    grokDispatchLive: true,
    feishuEgressLive: true,
    mcpHttpBearer: "test-mcp-bearer-secret-32chars",
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 7_200_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: null,
    feishuEncryptKey: FEISHU_FIXTURE.encryptKey,
    feishuVerificationToken: FEISHU_FIXTURE.verificationToken,
    feishuBotOpenId: BOT,
    bindings: [
      {
        bindingId: FEISHU_FIXTURE.bindingId,
        grokBotId: "3d97dad9-8a42-4cce-8c47-45d2bb72906d",
        grokWebhookUrl: "https://grok.example/routine",
        grokWebhookBearer: "whsec_vitest_only",
        feishuAppId: APP,
        feishuAppSecret: SECRET,
        feishuDomain: "https://open.feishu.cn",
        botOpenId: BOT,
      },
    ],
  };
}

function taskEvent(args: { eventId?: string; eventTypes: string[]; taskGuid?: string }) {
  return {
    schema: "2.0",
    header: {
      event_id: args.eventId ?? EVENT,
      event_type: "task.task.update_user_access_v2",
      create_time: "1766000000000",
      token: FEISHU_FIXTURE.verificationToken,
      app_id: APP,
      tenant_key: "tenant_vitest",
    },
    event: {
      task_guid: args.taskGuid ?? GUID,
      event_types: args.eventTypes,
    },
  };
}

function taskPayload(members = defaultMembers()) {
  return {
    code: 0,
    msg: "success",
    data: {
      task: {
        guid: GUID,
        summary: "写周报",
        description: "周五前完成",
        completed_at: "0",
        start: { timestamp: "1766000000000", is_all_day: false },
        due: { timestamp: "1766100000000", is_all_day: false },
        url: `https://applink.feishu.cn/client/todo/task?guid=${GUID}`,
        agent_task_status: "进行中",
        agent_task_progress: "一半",
        members,
        creator: { id: USER, type: "user", role: "creator", name: "李四" },
      },
    },
  };
}

function defaultMembers() {
  return [
    { id: APP, type: "app", role: "assignee", name: "任务助手" },
    { id: USER, type: "user", role: "follower", name: "李四" },
  ];
}

function commentsPayload(creator: { id: string; type: string; name: string }, content = "请今天看一下") {
  return {
    code: 0,
    data: {
      items: [
        {
          id: "7197020628442939411",
          content,
          creator,
          created_at: "1766050000000",
          resource_type: "task",
          resource_id: GUID,
        },
      ],
    },
  };
}

type Call = { url: string; method: string; body: string };

function installFetch(options?: {
  members?: ReturnType<typeof defaultMembers>;
  commentsFail?: boolean;
  commentsCreator?: { id: string; type: string; name: string };
  grokStatus?: number;
  hold?: Promise<void>;
}) {
  const calls: Call[] = [];
  const grokBodies: string[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = String(init?.body ?? "");
    calls.push({ url, method, body });
    if (options?.hold && url.includes("/task/v2/tasks/")) await options.hold;
    if (url.includes("grok.example")) {
      grokBodies.push(body);
      return new Response("ok", { status: options?.grokStatus ?? 200 });
    }
    if (url.includes("tenant_access_token")) {
      expect(body).toContain(APP);
      expect(body).toContain(SECRET);
      return Response.json({ code: 0, tenant_access_token: TOKEN, expire: 7200 });
    }
    if (url.includes("/task/v2/comments") && method === "GET") {
      if (options?.commentsFail) return Response.json({ code: 999, msg: "nope" }, { status: 200 });
      const creator = options?.commentsCreator ?? { id: USER, type: "user", name: "李四" };
      return Response.json(commentsPayload(creator));
    }
    if (url.includes("/task/v2/tasks/") && method === "GET") {
      return Response.json(taskPayload(options?.members));
    }
    if (url.includes("/task/v2/comments") && method === "POST") return Response.json({ code: 0, data: { comment: { id: "7197020628442939412" } } });
    if (method === "PATCH" && url.includes("/task/v2/tasks/")) return Response.json({ code: 0, data: { task: { guid: GUID } } });
    if (url.includes("append_task_steps")) return Response.json({ code: 0, data: {} });
    if (url.includes("register_agent")) return Response.json({ code: 0, data: { agent: { app_id: APP, app_name: "任务助手" } } });
    if (url.includes("task_subscription")) return Response.json({ code: 0, data: {} });
    return Response.json({ code: 0, data: {} });
  });
  return { calls, grokBodies, fetchImpl };
}

async function postTask(
  plaintext: unknown,
  deps: {
    config?: RelayConfig;
    store?: MemoryRelayStore;
    fetchImpl?: typeof fetch;
    defer?: (task: Promise<unknown>) => void;
  } = {}
) {
  const config = deps.config ?? liveConfig();
  const store = deps.store ?? new MemoryRelayStore();
  const orchestrator = new RelayOrchestrator({
    config,
    store,
    fetchImpl: deps.fetchImpl,
    defer: deps.defer,
  });
  const signed = await signedEncryptedBody({ plaintext });
  const response = await handleFeishuEventsRequest({
    request: new Request(`https://relay.test/feishu/${FEISHU_FIXTURE.bindingId}/events`, {
      method: "POST",
      headers: signed.headers,
      body: signed.body,
    }),
    bindingIdFromPath: FEISHU_FIXTURE.bindingId,
    config,
    createOrchestrator: () => orchestrator,
  });
  const text = await response.text();
  return { status: response.status, text, json: JSON.parse(text) as Record<string, unknown>, store, orchestrator };
}

describe("feishu task ingress", () => {
  it("keeps chat ingress on the message path", async () => {
    const config = liveConfig();
    config.masterDryRun = true;
    config.grokDispatchLive = false;
    config.feishuEgressLive = false;
    const { calls, fetchImpl } = installFetch();
    const res = await postTask(
      messagePlaintext({ messageId: "om_taskfilechat0001", chatType: "p2p", text: "仍是聊天" }),
      { config, fetchImpl }
    );
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ok: true, action: "dispatched", detail: "grok_dispatch_suppressed" });
    expect(calls.some((call) => call.url.includes("/task/v2/"))).toBe(false);
  });

  it("rejects a task event with a bad signature before dispatch", async () => {
    const signed = await signedEncryptedBody({
      plaintext: taskEvent({ eventTypes: ["task_create"] }),
      signature: "ab".repeat(32),
    });
    const response = await handleFeishuEventsRequest({
      request: new Request(`https://relay.test/feishu/${FEISHU_FIXTURE.bindingId}/events`, {
        method: "POST",
        headers: signed.headers,
        body: signed.body,
      }),
      bindingIdFromPath: FEISHU_FIXTURE.bindingId,
      config: liveConfig(),
      createOrchestrator: () => new RelayOrchestrator({ config: liveConfig(), store: new MemoryRelayStore() }),
    });
    expect(response.status).toBe(401);
  });

  it("dispatches a feishu.task envelope and dedups event_id", async () => {
    const { calls, grokBodies, fetchImpl } = installFetch();
    const store = new MemoryRelayStore();
    const first = await postTask(taskEvent({ eventTypes: ["task_summary_update", "task_custom_ping"] }), {
      store,
      fetchImpl,
    });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ ok: true, action: "dispatched" });
    expect(first.text).not.toContain("rcap_");
    expect(first.text).not.toContain(SECRET);
    expect(first.text).not.toContain(TOKEN);
    const envelope = JSON.parse(grokBodies[0] ?? "{}") as {
      event: string;
      relay_capability: string;
      skip_if_no_reply: string;
      from_whom: { open_id: string; name?: string; is_owner: boolean };
      feishu: Record<string, unknown>;
      message: { text: string };
      owner_bind?: { code?: string };
    };
    expect(envelope.event).toBe("feishu.task");
    expect(envelope.relay_capability).toMatch(/^rcap_/);
    expect(envelope.skip_if_no_reply).toContain("feishu_skip_reply");
    expect(envelope.from_whom).toEqual({ open_id: USER, name: "李四", is_owner: false });
    expect(envelope.feishu.task_guid).toBe(GUID);
    expect(envelope.feishu.task_event_types).toEqual(["task_summary_update", "task_custom_ping"]);
    expect(envelope.feishu.task_summary).toBe("写周报");
    expect(envelope.feishu.task_url).toContain("applink.feishu.cn");
    expect(envelope.feishu).not.toHaveProperty("chat_id");
    expect(envelope.feishu).not.toHaveProperty("sender_open_id");
    expect(JSON.stringify(envelope.feishu)).not.toContain(USER);
    expect(envelope.message.text).toContain("标题：写周报");
    expect(envelope.message.text).toContain("描述：周五前完成");
    expect(envelope.message.text).toContain("状态：未完成");
    expect(envelope.message.text).toContain("截止：");
    expect(envelope.message.text).toContain("李四：请今天看一下");
    expect(envelope.message.text).not.toContain(USER);
    expect(envelope.message.text).not.toContain(SECRET);
    if (envelope.owner_bind?.code) expect(envelope.message.text).not.toContain(envelope.owner_bind.code);
    const ctx = await store.getContext(envelope.relay_capability, Date.now());
    expect(ctx?.relayKind).toBe("task");
    expect(ctx?.taskGuid).toBe(GUID);
    expect(ctx?.expiresAtMs! - ctx?.createdAtMs!).toBe(7_200_000);
    expect(await store.listOpenInboundConversations(FEISHU_FIXTURE.bindingId, Date.now())).toEqual([]);
    const direct = await first.orchestrator.completeFeishuDirect({
      bindingId: FEISHU_FIXTURE.bindingId,
      text: "不应被任务挡住",
      idempotencyKey: "task-does-not-block-direct",
    });
    expect(direct.error).not.toBe("use_feishu_send_reply");

    const again = await postTask(taskEvent({ eventTypes: ["task_summary_update"] }), { store, fetchImpl });
    expect(again.json).toMatchObject({ ok: true, action: "duplicate" });
    expect(grokBodies).toHaveLength(1);
    const taskGets = calls.filter((call) => call.method === "GET" && call.url.includes("/task/v2/tasks/"));
    expect(taskGets).toHaveLength(1);
    expect(taskGets[0]?.url).toContain("user_id_type=open_id");
    expect(calls.some((call) => call.url.includes("/reactions"))).toBe(false);
  });

  it("returns accepted before a slow task fetch finishes", async () => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending: Promise<unknown>[] = [];
    const { grokBodies, fetchImpl } = installFetch({ hold });
    const started = postTask(taskEvent({ eventId: "evt_waituntil_0001", eventTypes: ["task_create"] }), {
      fetchImpl,
      defer: (task) => pending.push(task),
    });
    const res = await started;
    expect(res.json).toMatchObject({ ok: true, action: "accepted" });
    expect(grokBodies).toHaveLength(0);
    release();
    await Promise.all(pending);
    expect(grokBodies).toHaveLength(1);
    expect(JSON.parse(grokBodies[0] ?? "{}").event).toBe("feishu.task");
  });

  it("ignores task_deleted and agent lifecycle without calling Feishu", async () => {
    const { calls, fetchImpl } = installFetch();
    const deleted = await postTask(taskEvent({ eventId: "evt_deleted_000001", eventTypes: ["task_deleted"] }), {
      fetchImpl,
    });
    expect(deleted.json).toMatchObject({ ok: true, action: "ignored", detail: "task_deleted" });
    const lifecycle = await postTask(
      taskEvent({ eventId: "evt_agent_00000001", eventTypes: ["task_agent_start", "task_agent_stop"] }),
      { fetchImpl }
    );
    expect(lifecycle.json).toMatchObject({ ok: true, action: "ignored", detail: "task_agent_lifecycle" });
    expect(calls.some((call) => call.url.includes("open.feishu.cn"))).toBe(false);
    const replay = await postTask(taskEvent({ eventId: "evt_deleted_000001", eventTypes: ["task_deleted"] }), {
      store: deleted.store,
      fetchImpl,
    });
    expect(replay.json).toMatchObject({ ok: true, action: "duplicate" });
  });

  it("ignores tasks where this app is not a member", async () => {
    const { grokBodies, fetchImpl } = installFetch({
      members: [{ id: USER, type: "user", role: "assignee", name: "李四" }],
    });
    const res = await postTask(taskEvent({ eventId: "evt_notmember_0001", eventTypes: ["task_create"] }), { fetchImpl });
    expect(res.json).toMatchObject({ ok: true, action: "ignored", detail: "not_member" });
    expect(grokBodies).toHaveLength(0);
  });

  it("ignores a self comment when nothing else changed, and still dispatches other changes", async () => {
    const echo = installFetch({ commentsCreator: { id: APP, type: "app", name: "任务助手" } });
    const ignored = await postTask(taskEvent({ eventId: "evt_echo_000000001", eventTypes: ["task_comment_create"] }), {
      fetchImpl: echo.fetchImpl,
    });
    expect(ignored.json).toMatchObject({ ok: true, action: "ignored", detail: "self_comment" });
    expect(echo.grokBodies).toHaveLength(0);

    const mixed = installFetch({ commentsCreator: { id: BOT, type: "user", name: "任务助手" } });
    const dispatched = await postTask(
      taskEvent({ eventId: "evt_echo_plus_0001", eventTypes: ["task_comment_reply", "task_desc_update"] }),
      { fetchImpl: mixed.fetchImpl }
    );
    expect(dispatched.json).toMatchObject({ ok: true, action: "dispatched" });
    expect(JSON.parse(mixed.grokBodies[0] ?? "{}").feishu.task_event_types).toEqual([
      "task_comment_reply",
      "task_desc_update",
    ]);
  });

  it("still dispatches when the comment page fails", async () => {
    const { grokBodies, fetchImpl } = installFetch({ commentsFail: true });
    const res = await postTask(taskEvent({ eventId: "evt_cmtfail_00001", eventTypes: ["task_comment_update"] }), {
      fetchImpl,
    });
    expect(res.json).toMatchObject({ ok: true, action: "dispatched" });
    expect(JSON.parse(grokBodies[0] ?? "{}").message.text).toContain("暂时无法读取");
  });

  it("does not call Feishu while dry-run", async () => {
    const config = liveConfig();
    config.masterDryRun = true;
    config.feishuEgressLive = false;
    config.grokDispatchLive = false;
    const { calls, fetchImpl } = installFetch();
    const res = await postTask(taskEvent({ eventId: "evt_dryrun_0000001", eventTypes: ["task_create"] }), {
      config,
      fetchImpl,
    });
    expect(res.json).toMatchObject({ ok: true, action: "skipped", detail: "dry_run" });
    expect(calls).toHaveLength(0);
  });

  it("posts a task comment for feishu_send_reply and only consumes the capability on skip", async () => {
    const { calls, grokBodies, fetchImpl } = installFetch();
    const store = new MemoryRelayStore();
    const inbound = await postTask(taskEvent({ eventId: "evt_reply_0000001", eventTypes: ["task_create"] }), {
      store,
      fetchImpl,
    });
    const capability = (JSON.parse(grokBodies[0] ?? "{}") as { relay_capability: string }).relay_capability;
    const before = calls.length;
    const images = await inbound.orchestrator.completeFeishuReply({
      capabilityToken: capability,
      text: "带图",
      images: [{ url: "https://cdn.example/a.png" }],
    });
    expect(images).toEqual({ ok: false, error: "feishu_task_images_unsupported" });
    expect(calls).toHaveLength(before);

    const reply = await inbound.orchestrator.completeFeishuReply({
      capabilityToken: capability,
      text: "写好了",
    });
    expect(reply).toMatchObject({ ok: true, dryRun: false });
    const comment = calls.filter((call) => call.method === "POST" && call.url.includes("/task/v2/comments"));
    expect(comment).toHaveLength(1);
    expect(JSON.parse(comment[0]!.body)).toMatchObject({
      content: "写好了",
      resource_type: "task",
      resource_id: GUID,
    });
    expect(comment[0]?.url).toContain("user_id_type=open_id");
    expect(calls.some((call) => call.url.includes("/im/v1/messages"))).toBe(false);
    expect(calls.some((call) => call.url.includes("/reactions"))).toBe(false);
    expect(JSON.stringify(reply)).not.toContain(TOKEN);
    expect(JSON.stringify(reply)).not.toContain(SECRET);

    const duplicate = await inbound.orchestrator.completeFeishuReply({
      capabilityToken: capability,
      text: "再写一次",
    });
    expect(duplicate).toMatchObject({ ok: true, duplicate: true });
    expect(calls.filter((call) => call.method === "POST" && call.url.includes("/task/v2/comments"))).toHaveLength(1);

    const skipInbound = await postTask(taskEvent({ eventId: "evt_skip_00000001", eventTypes: ["task_reminder_fire"] }), {
      store,
      fetchImpl,
    });
    const skipCapability = (JSON.parse(grokBodies.at(-1) ?? "{}") as { relay_capability: string }).relay_capability;
    const reactionCalls = calls.length;
    const skipped = await skipInbound.orchestrator.declineFeishuReply({ capabilityToken: skipCapability });
    expect(skipped).toMatchObject({ ok: true });
    expect(calls.slice(reactionCalls).some((call) => call.url.includes("/reactions") || call.url.includes("/im/v1/"))).toBe(false);
    const late = await skipInbound.orchestrator.completeFeishuReply({ capabilityToken: skipCapability, text: "不该发出" });
    expect(late).toEqual({ ok: false, error: "turn_declined" });
  });
});

describe("feishu task tools", () => {
  it("rejects raw ids and invalid bearers without echoing them", () => {
    expect(readTaskGetArgs({ task_guid: GUID, open_id: USER })).toEqual({
      ok: false,
      error: "unexpected_recipient_field",
    });
    expect(readTaskGetArgs({ task_guid: USER })).toEqual({ ok: false, error: "feishu_task_target_invalid" });
    expect(readTaskSetupArgs({ app_secret: SECRET })).toEqual({ ok: false, error: "unexpected_field" });
    expect(readTaskListCommentsArgs({ task_guid: GUID, page_size: 0 })).toEqual({ ok: false, error: "invalid_task_args" });
    expect(readTaskCommentArgs({ task_guid: GUID, text: "好", reply_to_comment_id: "abc" })).toEqual({
      ok: false,
      error: "feishu_task_comment_invalid",
    });
    expect(readTaskCompleteArgs({ task_guid: GUID, completed: "yes" })).toEqual({ ok: false, error: "invalid_task_args" });
    expect(readTaskUpdateArgs({ task_guid: GUID })).toEqual({ ok: false, error: "invalid_task_args" });
    expect(readTaskAppendStepsArgs({ task_guid: GUID, steps: [{ content: "做完", note: "x" }] })).toEqual({
      ok: false,
      error: "unexpected_field",
    });
    const parsed = readTaskGetArgs({ task_guid: GUID, mcp_bearer: "not-a-real-bearer-value" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const identity = resolveDirectSendCaller({
      headerBindingId: FEISHU_FIXTURE.bindingId,
      bodyBearer: parsed.mcpBearer,
      config: liveConfig(),
    });
    expect(identity).toEqual({ ok: false, error: "invalid_mcp_bearer" });
    expect(JSON.stringify(identity)).not.toContain("not-a-real-bearer-value");
  });

  it("runs the seven task tools against the binding tenant token", async () => {
    const { calls, fetchImpl } = installFetch();
    const orch = new RelayOrchestrator({ config: liveConfig(), store: new MemoryRelayStore(), fetchImpl });
    const bindingId = FEISHU_FIXTURE.bindingId;
    const loaded = await orch.getFeishuTask({ bindingId, taskGuid: GUID });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.task.summary).toBe("写周报");
      expect(loaded.task.completed).toBe(false);
      expect(loaded.task.url).toContain("applink.feishu.cn");
      expect(JSON.stringify(loaded.task)).not.toContain(USER);
      expect(JSON.stringify(loaded.task)).not.toContain(TOKEN);
    }
    const listed = await orch.listFeishuTaskComments({ bindingId, taskGuid: GUID, pageSize: 20 });
    expect(listed).toMatchObject({
      ok: true,
      comments: [{ comment_id: "7197020628442939411", author_name: "李四", content: "请今天看一下" }],
    });
    expect(JSON.stringify(listed)).not.toContain(USER);
    const commented = await orch.commentOnFeishuTask({
      bindingId,
      taskGuid: GUID,
      text: "收到",
      replyToCommentId: "7197020628442939411",
    });
    expect(commented).toMatchObject({ ok: true, commentId: "7197020628442939412" });
    let now = 1_766_100_000_000;
    const timed = new RelayOrchestrator({
      config: liveConfig(),
      store: new MemoryRelayStore(),
      fetchImpl,
      now: () => now,
    });
    expect(await timed.completeFeishuTask({ bindingId, taskGuid: GUID, completed: true })).toEqual({ ok: true });
    expect(await timed.completeFeishuTask({ bindingId, taskGuid: GUID, completed: false })).toEqual({ ok: true });
    expect(await timed.updateFeishuTask({ bindingId, taskGuid: GUID, summary: "新标题", agentTaskProgress: "完成" })).toEqual({
      ok: true,
    });
    expect(
      await timed.appendFeishuTaskSteps({
        bindingId,
        taskGuid: GUID,
        steps: [{ content: "已核对", quote: "周报", timestamp: "1766100000000" }],
        idempotentKey: "step-key-01",
      })
    ).toEqual({ ok: true });
    const setup = await timed.setupFeishuTaskAgent({ bindingId });
    expect(setup).toEqual({
      ok: true,
      register: { ok: true, app_name: "任务助手" },
      subscription: { ok: true },
    });
    expect(JSON.stringify(setup)).not.toContain(APP);
    expect(JSON.stringify(setup)).not.toContain(TOKEN);

    const patch = calls.filter((call) => call.method === "PATCH");
    expect(JSON.parse(patch[0]!.body)).toEqual({ task: { completed_at: String(now) }, update_fields: ["completed_at"] });
    expect(JSON.parse(patch[1]!.body)).toEqual({ task: { completed_at: "0" }, update_fields: ["completed_at"] });
    expect(JSON.parse(patch[2]!.body)).toEqual({
      task: { summary: "新标题", agent_task_progress: "完成" },
      update_fields: ["summary", "agent_task_progress"],
    });
    const steps = calls.find((call) => call.url.includes("append_task_steps"));
    expect(JSON.parse(steps!.body)).toEqual({
      task_guid: GUID,
      task_steps: [{ content: "已核对", quote: "周报", timestamp: "1766100000000" }],
      idempotent_key: "step-key-01",
    });
    const register = calls.find((call) => call.url.includes("register_agent"));
    expect(register?.method).toBe("POST");
    expect(register?.body).toBe("");
    expect(calls.some((call) => call.url.includes("task_subscription") && call.url.includes("user_id_type=open_id"))).toBe(true);
    const tokenCalls = calls.filter((call) => call.url.includes("tenant_access_token"));
    expect(tokenCalls.length).toBeGreaterThan(0);
    expect(calls.some((call) => call.body.includes(TOKEN))).toBe(false);
  });

  it("does not call Feishu for task tools while egress is off", async () => {
    const config = liveConfig();
    config.masterDryRun = true;
    config.feishuEgressLive = false;
    const { calls, fetchImpl } = installFetch();
    const orch = new RelayOrchestrator({ config, store: new MemoryRelayStore(), fetchImpl });
    const got = await orch.getFeishuTask({ bindingId: FEISHU_FIXTURE.bindingId, taskGuid: GUID });
    expect(got).toEqual({ ok: false, dryRun: true, error: "feishu_egress_disabled" });
    const setup = await orch.setupFeishuTaskAgent({ bindingId: FEISHU_FIXTURE.bindingId });
    expect(setup).toEqual({ ok: false, dryRun: true, error: "feishu_egress_disabled" });
    expect(calls).toHaveLength(0);
  });
});
