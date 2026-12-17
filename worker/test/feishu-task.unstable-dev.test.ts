/**
 * Task ingress and task MCP tools against workerd (wrangler unstable_dev + local D1).
 * The Feishu mock is local. This is not a real Feishu call.
 */
import http from "node:http";
import { unstable_dev } from "wrangler";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Unstable_DevWorker } from "wrangler";
import { FEISHU_FIXTURE, messagePlaintext, signedEncryptedBody } from "./feishu-fixtures";
import { connectMcpClient, workerOrigin } from "./worker-mcp-helpers";

const BEARER = "test-mcp-bearer-secret-32chars";
const SECRET = "vitest-app-secret-value";
const TOKEN = "t-vitest-token";
const GUID = "2451a8fb-024e-4f92-9843-2b27e31a7881";
const USER = FEISHU_FIXTURE.userOpenId;
const APP = FEISHU_FIXTURE.appId;

type Seen = { url?: string; method?: string; body: string };

function listen(handler: http.RequestListener): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function taskEvent(eventId: string, eventTypes: string[]) {
  return {
    schema: "2.0",
    header: {
      event_id: eventId,
      event_type: "task.task.update_user_access_v2",
      create_time: "1766000000000",
      token: FEISHU_FIXTURE.verificationToken,
      app_id: APP,
      tenant_key: "tenant_vitest",
    },
    event: { task_guid: GUID, event_types: eventTypes },
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 5_000) throw new Error("timed out waiting for task dispatch");
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

describe("feishu task workerd", () => {
  let worker: Unstable_DevWorker;
  let closeAll: () => Promise<void>;
  const seen: Seen[] = [];
  const grokBodies: string[] = [];

  beforeAll(async () => {
    const feishu = await listen(async (req, res) => {
      const body = await readBody(req);
      seen.push({ url: req.url, method: req.method, body });
      if (req.url?.includes("tenant_access_token")) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ code: 0, tenant_access_token: TOKEN, expire: 7200 })
        );
        return;
      }
      if (req.method === "GET" && req.url?.includes("/task/v2/comments")) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  id: "7197020628442939411",
                  content: "请今天看一下",
                  created_at: "1766050000000",
                  creator: { id: USER, type: "user", name: "李四" },
                },
              ],
            },
          })
        );
        return;
      }
      if (req.method === "GET" && req.url?.includes("/task/v2/tasks/")) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            code: 0,
            data: {
              task: {
                summary: "写周报",
                description: "周五前完成",
                completed_at: "0",
                due: { timestamp: "1766100000000", is_all_day: false },
                url: `https://applink.feishu.cn/client/todo/task?guid=${GUID}`,
                members: [
                  { id: APP, type: "app", role: "assignee" },
                  { id: USER, type: "user", role: "follower", name: "李四" },
                ],
                creator: { id: USER, type: "user", role: "creator", name: "李四" },
              },
            },
          })
        );
        return;
      }
      if (req.method === "POST" && req.url?.includes("/reactions")) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ code: 0, data: { reaction_id: "react_workerd_task" } })
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { comment: { id: "7197020628442939499" }, agent: { app_name: "任务助手" } } }));
    });
    const grok = await listen(async (req, res) => {
      grokBodies.push(await readBody(req));
      res.writeHead(200).end("ok");
    });
    worker = await unstable_dev("src/index.ts", {
      config: "wrangler.vitest-feishu-ingress.toml",
      local: true,
      experimental: { disableExperimentalWarning: true },
      vars: {
        RELAY_DRY_RUN: "false",
        RELAY_GROK_DISPATCH_LIVE: "true",
        RELAY_FEISHU_EGRESS_LIVE: "true",
        PILOT_FEISHU_APP_SECRET: SECRET,
        PILOT_FEISHU_DOMAIN: feishu.origin,
        PILOT_GROK_WEBHOOK_URL: `${grok.origin}/routine`,
        PILOT_GROK_WEBHOOK_BEARER: "whsec_vitest_only",
      },
    });
    closeAll = async () => {
      await worker.stop();
      await feishu.close();
      await grok.close();
    };
  }, 120_000);

  afterAll(async () => {
    await closeAll?.();
  });

  async function post(plaintext: unknown) {
    const signed = await signedEncryptedBody({ plaintext });
    const response = await worker.fetch(`${workerOrigin(worker)}/feishu/${FEISHU_FIXTURE.bindingId}/events`, {
      method: "POST",
      headers: signed.headers,
      body: signed.body,
    });
    const text = await response.text();
    return { status: response.status, text, json: JSON.parse(text) as Record<string, unknown> };
  }

  it("still dispatches chat messages and accepts task events on the same route", async () => {
    const chat = await post(
      messagePlaintext({ messageId: `om_wdchat${Date.now()}`, chatType: "p2p", text: "聊天仍在" })
    );
    expect(chat.status).toBe(200);
    expect(chat.json.action).toBe("dispatched");
    await waitFor(() => grokBodies.some((body) => body.includes("feishu.message") && body.includes("聊天仍在")));

    const eventId = `evt_wd_${Date.now()}`;
    const task = await post(taskEvent(eventId, ["task_summary_update"]));
    expect(task.status).toBe(200);
    expect(task.json).toMatchObject({ ok: true, action: "accepted" });
    expect(task.text).not.toContain("rcap_");
    expect(task.text).not.toContain(SECRET);
    expect(task.text).not.toContain(TOKEN);
    await waitFor(() => grokBodies.some((body) => body.includes('"event":"feishu.task"')));
    const envelope = JSON.parse(grokBodies.find((body) => body.includes('"event":"feishu.task"')) ?? "{}") as {
      relay_capability: string;
      event: string;
      feishu: { task_guid: string; task_summary?: string; sender_open_id?: string };
      message: { text: string };
      from_whom: { open_id: string; name?: string };
    };
    expect(envelope.event).toBe("feishu.task");
    expect(envelope.feishu.task_guid).toBe(GUID);
    expect(envelope.feishu.task_summary).toBe("写周报");
    expect(envelope.feishu.sender_open_id).toBeUndefined();
    expect(envelope.message.text).toContain("标题：写周报");
    expect(envelope.message.text).not.toContain(USER);
    expect(envelope.from_whom.name).toBe("李四");

    const again = await post(taskEvent(eventId, ["task_summary_update"]));
    expect(again.json).toMatchObject({ ok: true, action: "duplicate" });

    const deleted = await post(taskEvent(`evt_del_${Date.now()}`, ["task_deleted"]));
    expect(deleted.json).toMatchObject({ ok: true, action: "ignored", detail: "task_deleted" });

    const client = await connectMcpClient(worker, BEARER, "task-workerd");
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of [
      "feishu_send_reply",
      "feishu_skip_reply",
      "feishu_send_direct",
      "feishu_owner_code",
      "feishu_list_chats",
      "feishu_task_get",
      "feishu_task_list_comments",
      "feishu_task_comment",
      "feishu_task_complete",
      "feishu_task_update",
      "feishu_task_append_steps",
      "feishu_task_setup",
    ]) {
      expect(names).toContain(name);
    }

    const reply = await client.callTool({
      name: "feishu_send_reply",
      arguments: { relay_capability: envelope.relay_capability, text: "任务评论" },
    });
    const replyText = reply.content?.find((item) => item.type === "text");
    expect(replyText?.type).toBe("text");
    if (replyText?.type === "text") {
      const parsed = JSON.parse(replyText.text) as { ok: boolean; dryRun?: boolean };
      expect(parsed.ok).toBe(true);
      expect(parsed.dryRun).toBe(false);
      expect(replyText.text).not.toContain(TOKEN);
      expect(replyText.text).not.toContain(SECRET);
      expect(replyText.text).not.toContain(USER);
    }
    const commentPosts = seen.filter((hit) => hit.method === "POST" && hit.url?.includes("/task/v2/comments"));
    expect(commentPosts.some((hit) => hit.body.includes("任务评论") && hit.body.includes(GUID))).toBe(true);
    expect(seen.some((hit) => hit.url?.includes("/im/v1/messages") && hit.body.includes("任务评论"))).toBe(false);

    const got = await client.callTool({
      name: "feishu_task_get",
      arguments: { task_guid: GUID },
    });
    const gotText = got.content?.find((item) => item.type === "text");
    if (gotText?.type === "text") {
      const parsed = JSON.parse(gotText.text) as { ok: boolean; task?: { summary?: string } };
      expect(parsed.ok).toBe(true);
      expect(parsed.task?.summary).toBe("写周报");
      expect(gotText.text).not.toContain(USER);
      expect(gotText.text).not.toContain(TOKEN);
    }
    const denied = await client.callTool({
      name: "feishu_task_get",
      arguments: { task_guid: GUID, mcp_bearer: "not-a-real-bearer-value", open_id: USER },
    });
    const deniedText = denied.content?.find((item) => item.type === "text");
    if (deniedText?.type === "text") {
      expect(deniedText.text.includes("unexpected_recipient_field") || deniedText.text.includes("Invalid arguments")).toBe(true);
      expect(deniedText.text).not.toContain("not-a-real-bearer-value");
      expect(deniedText.text).not.toContain(USER);
      expect(deniedText.text).not.toContain(SECRET);
      expect(deniedText.text).not.toContain(TOKEN);
    }
    const setup = await client.callTool({ name: "feishu_task_setup", arguments: {} });
    const setupText = setup.content?.find((item) => item.type === "text");
    if (setupText?.type === "text") {
      const parsed = JSON.parse(setupText.text) as { ok: boolean; register?: { app_name?: string } };
      expect(parsed.ok).toBe(true);
      expect(parsed.register?.app_name).toBe("任务助手");
      expect(setupText.text).not.toContain(APP);
      expect(setupText.text).not.toContain(TOKEN);
    }
    expect(seen.some((hit) => hit.url?.includes("register_agent") && hit.method === "POST")).toBe(true);
    expect(seen.some((hit) => hit.url?.includes("task_subscription"))).toBe(true);
    await client.close();
  });
});
