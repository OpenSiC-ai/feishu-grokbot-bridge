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
const EMPTY_GUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const PERM_GUID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const TIMEOUT_GUID = "cccccccc-dddd-4eee-8fff-000000000001";
const ATT_A = "f67de94d-68f8-4258-8b7e-3e7eb4740a2e";
const ATT_B = "a11de94d-68f8-4258-8b7e-3e7eb4740b3f";
const ATT_URL_A = "https://internal-api-drive-stream.feishu.cn/space/api/box/stream/download/authcode/?code=week-a";
const ATT_URL_B = "https://internal-api-drive-stream.feishu.cn/space/api/box/stream/download/authcode/?code=shot-b";
const FILE_TOKEN = "boxcn-secret-file-token";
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

function taskEvent(eventId: string, eventTypes: string[], taskGuid = GUID) {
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
    event: { task_guid: taskGuid, event_types: eventTypes },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for task dispatch");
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
      if (req.method === "GET" && req.url?.includes("/task/v2/attachments")) {
        const url = req.url;
        if (url.includes(TIMEOUT_GUID)) {
          const timer = setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { items: [] } }));
            }
          }, 12_000);
          req.on("close", () => {
            clearTimeout(timer);
            if (!res.writableEnded) res.end();
          });
          return;
        }
        if (url.includes(PERM_GUID)) {
          res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ code: 99991672, msg: "forbidden" }));
          return;
        }
        if (url.includes("1470403a-68f8-4258-8b7e-3e7eb4740a2e")) {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ code: 1470403, msg: "forbidden" }));
          return;
        }
        if (url.includes("/task/v2/attachments/")) {
          const guid = decodeURIComponent(url.split("/task/v2/attachments/")[1]?.split("?")[0] ?? "");
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              code: 0,
              data: {
                attachment: {
                  guid,
                  name: "周报.pdf",
                  size: 2048,
                  url: `${ATT_URL_A}&fresh=1`,
                  uploaded_at: "1766050000000",
                  file_token: FILE_TOKEN,
                  uploader: { id: USER, type: "user" },
                  resource: { type: "task", id: GUID },
                },
              },
            })
          );
          return;
        }
        if (url.includes(EMPTY_GUID)) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { items: [] } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  guid: ATT_A,
                  name: "周报.pdf",
                  size: 2048,
                  url: ATT_URL_A,
                  uploaded_at: "1766050000000",
                  file_token: FILE_TOKEN,
                  uploader: { id: USER, type: "user" },
                  resource: { type: "task", id: GUID },
                },
                {
                  guid: ATT_B,
                  name: "截图.png",
                  size: 99,
                  url: ATT_URL_B,
                  uploaded_at: "1766051000000",
                  uploader: { id: USER, type: "user" },
                },
              ],
            },
          })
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
    expect(envelope.message.text).toContain(`周报.pdf，2048 字节，attachment_guid=${ATT_A}`);
    expect(envelope.message.text).toContain(`截图.png，99 字节，attachment_guid=${ATT_B}`);
    expect(envelope.message.text).toContain(ATT_URL_A);
    expect(envelope.message.text).toContain(ATT_URL_B);
    expect(envelope.message.text).toContain("临时下载链接约 3 分钟有效，过期可调用 feishu_task_get_attachment 刷新。");
    expect(envelope.message.text).not.toContain(USER);
    expect(envelope.message.text).not.toContain(FILE_TOKEN);
    expect(envelope.from_whom.name).toBe("李四");

    const empty = await post(taskEvent(`evt_empty_${Date.now()}`, ["task_create"], EMPTY_GUID));
    expect(empty.json).toMatchObject({ ok: true, action: "accepted" });
    await waitFor(() => grokBodies.some((body) => body.includes(EMPTY_GUID)));
    const emptyText = (JSON.parse(grokBodies.find((body) => body.includes(EMPTY_GUID)) ?? "{}") as { message: { text: string } }).message.text;
    expect(emptyText).toContain("附件：无");
    expect(emptyText).not.toContain(USER);

    const permWake = await post(taskEvent(`evt_perm_${Date.now()}`, ["task_desc_update"], PERM_GUID));
    expect(permWake.json).toMatchObject({ ok: true, action: "accepted" });
    await waitFor(() => grokBodies.some((body) => body.includes(PERM_GUID)));
    const permText = (JSON.parse(grokBodies.find((body) => body.includes(PERM_GUID)) ?? "{}") as { message: { text: string } }).message.text;
    expect(permText).toContain("标题：写周报");
    expect(permText).toContain("附件：暂时无法读取");
    expect(permText).not.toContain(USER);
    expect(permText).not.toContain(FILE_TOKEN);

    const slow = await post(taskEvent(`evt_slow_${Date.now()}`, ["task_create"], TIMEOUT_GUID));
    expect(slow.json).toMatchObject({ ok: true, action: "accepted" });
    await waitFor(() => grokBodies.some((body) => body.includes(TIMEOUT_GUID)), 20_000);
    const slowText = (JSON.parse(grokBodies.find((body) => body.includes(TIMEOUT_GUID)) ?? "{}") as { message: { text: string } }).message.text;
    expect(slowText).toContain("附件：暂时无法读取");
    expect(slowText).toContain("标题：写周报");

    const again = await post(taskEvent(eventId, ["task_summary_update"]));
    expect(again.json).toMatchObject({ ok: true, action: "duplicate" });

    const deleted = await post(taskEvent(`evt_del_${Date.now()}`, ["task_deleted"]));
    expect(deleted.json).toMatchObject({ ok: true, action: "ignored", detail: "task_deleted" });

    const client = await connectMcpClient(worker, BEARER, "task-workerd");
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toHaveLength(17);
    for (const name of [
      "feishu_send_reply",
      "feishu_get_inbound_image",
      "feishu_skip_reply",
      "feishu_send_direct",
      "feishu_owner_code",
      "feishu_list_chats",
      "feishu_task_get",
      "feishu_task_list_comments",
      "feishu_task_list_attachments",
      "feishu_task_get_attachment",
      "feishu_task_comment",
      "feishu_task_complete",
      "feishu_task_update",
      "feishu_task_append_steps",
      "feishu_task_setup",
      "feishu_tasklist_list",
      "feishu_tasklist_list_tasks",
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
    const listed = await client.callTool({
      name: "feishu_task_list_attachments",
      arguments: { task_guid: GUID, page_size: 20 },
    });
    const listedText = listed.content?.find((item) => item.type === "text");
    if (listedText?.type === "text") {
      const parsed = JSON.parse(listedText.text) as { ok: boolean; attachments?: Array<{ guid: string; url?: string }> };
      expect(parsed.ok).toBe(true);
      expect(parsed.attachments?.map((item) => item.guid)).toEqual([ATT_A, ATT_B]);
      expect(parsed.attachments?.[0]?.url).toBe(ATT_URL_A);
      expect(listedText.text).not.toContain(USER);
      expect(listedText.text).not.toContain(FILE_TOKEN);
      expect(listedText.text).not.toContain("uploader");
    }
    const fresh = await client.callTool({
      name: "feishu_task_get_attachment",
      arguments: { attachment_guid: ATT_A },
    });
    const freshText = fresh.content?.find((item) => item.type === "text");
    if (freshText?.type === "text") {
      const parsed = JSON.parse(freshText.text) as { ok: boolean; attachment?: { url?: string; guid?: string } };
      expect(parsed.ok).toBe(true);
      expect(parsed.attachment?.guid).toBe(ATT_A);
      expect(parsed.attachment?.url).toContain("fresh=1");
      expect(freshText.text).not.toContain(USER);
      expect(freshText.text).not.toContain(FILE_TOKEN);
      expect(freshText.text).not.toContain("uploader");
    }
    const badGuid = await client.callTool({
      name: "feishu_task_get_attachment",
      arguments: { attachment_guid: USER, chat_id: "oc_abcdefghij" },
    });
    const badText = badGuid.content?.find((item) => item.type === "text");
    if (badText?.type === "text") {
      expect(
        badText.text.includes("feishu_task_attachment_invalid") ||
          badText.text.includes("unexpected_recipient_field") ||
          badText.text.includes("Invalid arguments")
      ).toBe(true);
      expect(badText.text).not.toContain(USER);
      expect(badText.text).not.toContain(SECRET);
      expect(badText.text).not.toContain(TOKEN);
    }
    const scopeDenied = await client.callTool({
      name: "feishu_task_get_attachment",
      arguments: { attachment_guid: "1470403a-68f8-4258-8b7e-3e7eb4740a2e" },
    });
    const scopeText = scopeDenied.content?.find((item) => item.type === "text");
    if (scopeText?.type === "text") {
      const parsed = JSON.parse(scopeText.text) as { ok: boolean; error?: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toBe("feishu_api_error");
      expect(scopeText.text).not.toContain(USER);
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
