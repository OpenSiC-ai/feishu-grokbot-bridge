/**
 * workerd: feishu_send_direct prefers the body MCP bearer.
 * Fixtures only. These strings are not production secrets.
 */
import { execFileSync } from "node:child_process";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_dev } from "wrangler";
import { describe, expect, it } from "vitest";
import { messagePlaintext, signedEncryptedBody } from "./feishu-fixtures";
import { connectMcpClient, workerOrigin } from "./worker-mcp-helpers";
import { renderMcpBearerUpdateSql, renderPlainBindingSql } from "../src/store/binding-plain-sql";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const WRANGLER = path.join(ROOT, "node_modules/wrangler/bin/wrangler.js");
const CONFIG = "wrangler.vitest-feishu-ingress.toml";

const SHARED = "test-mcp-bearer-secret-32chars";
const WU_BEARER = "fixture-wu-mcp-bearer-32chars";
const UNKNOWN_BEARER = "fixture-unknown-bearer-32";
const JIANG_APP = "cli_vitestnotarealapp";
const JIANG_SECRET = "vitest-app-secret-value";
const WU_SECRET = "wu-app-secret-fixture-value";
const JIANG_OPEN = "ou_jiangknownuser0001";

type Hit = { url?: string; body: string };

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

function toolText(result: { content?: Array<{ type: string; text?: string }> }): string {
  const block = result.content?.find((item) => item.type === "text");
  return block?.type === "text" ? block.text ?? "" : "";
}

function tokenApps(hits: Hit[]): string[] {
  return hits.filter((hit) => hit.url?.includes("tenant_access_token")).map((hit) => JSON.parse(hit.body).app_id as string);
}

function messageReceives(hits: Hit[]): string[] {
  return hits
    .filter((hit) => hit.url?.includes("/im/v1/messages?") && hit.url.includes("receive_id_type="))
    .map((hit) => JSON.parse(hit.body).receive_id as string);
}

function seedDatabase(persistTo: string): void {
  const sqlPath = path.join(persistTo, "seed.sql");
  const sql = [
    renderPlainBindingSql(
      {
        bindingId: "pilot-wu-sichun",
        grokBotId: "22222222-2222-4222-8222-222222222222",
        feishuAppId: "cli_wufixtureapp01",
        feishuDomain: "https://open.feishu.cn",
        botOpenId: "ou_wubotopenhealth0001",
        groupResponse: "mention",
      },
      { appSecret: WU_SECRET },
      10
    ),
    renderMcpBearerUpdateSql("pilot-wu-sichun", WU_BEARER, 11),
    `INSERT INTO known_direct_targets (
      binding_id, kind, receive_id, receive_id_type, display_name, chat_id, updated_at_ms
    ) VALUES (
      'pilot-jiang-sicheng', 'p2p', '${JIANG_OPEN}', 'open_id', '蒋的会话', 'oc_jiangknownchat0001', 1
    );`,
  ].join("\n");
  writeFileSync(sqlPath, sql);
  const common = [WRANGLER, "d1"];
  execFileSync(process.execPath, [...common, "migrations", "apply", "RELAY_DB", "--local", "--persist-to", persistTo, "--config", CONFIG, "--force"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  execFileSync(process.execPath, [...common, "execute", "RELAY_DB", "--local", "--persist-to", persistTo, "--config", CONFIG, "--file", sqlPath], {
    cwd: ROOT,
    encoding: "utf8",
  });
  rmSync(sqlPath);
}

describe("feishu_send_direct body bearer inside workerd", () => {
  it("uses the body bearer, falls back to the header, and leaves reply on the capability", async () => {
    const seen: Hit[] = [];
    const grokPosts: string[] = [];
    const feishu = await listen(async (req, res) => {
      const body = await readBody(req);
      seen.push({ url: req.url, body });
      if (req.url?.includes("tenant_access_token")) {
        const appId = JSON.parse(body).app_id as string;
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ code: 0, tenant_access_token: `t-${appId}`, expire: 7200 })
        );
        return;
      }
      if (req.method === "DELETE") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: {} }));
        return;
      }
      if (req.url?.includes("/reactions")) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ code: 0, data: { reaction_id: "react_bodybearer01" } })
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ code: 0, data: { message_id: "om_createdbymock01", chat_id: "oc_jiangknownchat0001" } })
      );
    });
    const grok = await listen(async (req, res) => {
      grokPosts.push(await readBody(req));
      res.writeHead(200).end("ok");
    });
    const persistTo = mkdtempSync(path.join(os.tmpdir(), "relay-direct-bearer-"));
    seedDatabase(persistTo);
    const worker = await unstable_dev("src/index.ts", {
      config: CONFIG,
      local: true,
      persistTo,
      experimental: { disableExperimentalWarning: true },
      vars: {
        RELAY_DRY_RUN: "false",
        RELAY_GROK_DISPATCH_LIVE: "true",
        RELAY_FEISHU_EGRESS_LIVE: "true",
        PILOT_FEISHU_DOMAIN: feishu.origin,
        PILOT_FEISHU_APP_SECRET: JIANG_SECRET,
        PILOT_GROK_WEBHOOK_URL: `${grok.origin}/routine`,
      },
    });

    let cursor = 0;
    function freshHits(): Hit[] {
      const next = seen.slice(cursor);
      cursor = seen.length;
      return next;
    }

    try {
      const health = await worker.fetch(`${workerOrigin(worker)}/healthz`);
      const healthText = await health.text();
      const healthJson = JSON.parse(healthText) as { feishu_bindings: Array<{ binding_id: string }> };
      expect(healthJson.feishu_bindings.map((item) => item.binding_id)).toEqual(["pilot-jiang-sicheng", "pilot-wu-sichun"]);
      expect(healthText).not.toContain(SHARED);
      expect(healthText).not.toContain(WU_BEARER);
      expect(healthText).not.toContain(JIANG_SECRET);
      expect(healthText).not.toContain(WU_SECRET);

      const denied = await worker.fetch(`${workerOrigin(worker)}/mcp`, {
        method: "POST",
        headers: { authorization: "Bearer not-a-real-bearer", "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "feishu_send_direct",
            arguments: { text: "进不了门", idempotency_key: "workerd-denied", mcp_bearer: WU_BEARER },
          },
        }),
      });
      expect(denied.status).toBe(401);
      expect(await denied.text()).not.toContain(WU_BEARER);

      const asJiang = await connectMcpClient(worker, SHARED, "workerd-jiang");
      const asWu = await connectMcpClient(worker, WU_BEARER, "workerd-wu");
      freshHits();

      const headerJiang = await asJiang.callTool({
        name: "feishu_send_direct",
        arguments: { text: "请求头蒋", idempotency_key: "workerd-header-jiang" },
      });
      expect(JSON.parse(toolText(headerJiang))).toMatchObject({ ok: true, dryRun: false });
      const headerHits = freshHits();
      expect(tokenApps(headerHits)).toEqual([JIANG_APP]);
      expect(messageReceives(headerHits)).toEqual([JIANG_OPEN]);

      const headerWu = await asWu.callTool({
        name: "feishu_send_direct",
        arguments: { text: "请求头吴", idempotency_key: "workerd-header-wu" },
      });
      expect(JSON.parse(toolText(headerWu))).toEqual({ ok: false, error: "target_required" });
      expect(freshHits()).toEqual([]);

      const bodyWu = await asJiang.callTool({
        name: "feishu_send_direct",
        arguments: { text: "请求体吴", idempotency_key: "workerd-body-wu", mcp_bearer: WU_BEARER },
      });
      expect(JSON.parse(toolText(bodyWu))).toEqual({ ok: false, error: "target_required" });
      expect(toolText(bodyWu)).not.toContain(WU_BEARER);
      expect(freshHits()).toEqual([]);

      const bodyJiang = await asWu.callTool({
        name: "feishu_send_direct",
        arguments: { text: "请求体共用钥匙", idempotency_key: "workerd-body-shared", mcp_bearer: SHARED },
      });
      expect(JSON.parse(toolText(bodyJiang))).toMatchObject({ ok: true, dryRun: false });
      expect(toolText(bodyJiang)).not.toContain(SHARED);
      const jiangHits = freshHits();
      expect(tokenApps(jiangHits)).toEqual([JIANG_APP]);
      expect(messageReceives(jiangHits)).toEqual([JIANG_OPEN]);
      expect(jiangHits.some((hit) => hit.body.includes(JIANG_SECRET))).toBe(true);
      expect(jiangHits.some((hit) => hit.body.includes(WU_SECRET))).toBe(false);

      const bad = await asJiang.callTool({
        name: "feishu_send_direct",
        arguments: { text: "无效钥匙", idempotency_key: "workerd-body-bad", mcp_bearer: UNKNOWN_BEARER },
      });
      expect(JSON.parse(toolText(bad))).toEqual({ ok: false, error: "invalid_mcp_bearer" });
      expect(toolText(bad)).not.toContain(UNKNOWN_BEARER);
      expect(freshHits()).toEqual([]);

      const empty = await asJiang.callTool({
        name: "feishu_send_direct",
        arguments: { text: "空钥匙", idempotency_key: "workerd-body-empty", mcp_bearer: "" },
      });
      expect(JSON.parse(toolText(empty))).toEqual({ ok: false, error: "invalid_mcp_bearer" });
      expect(freshHits()).toEqual([]);

      const stamp = `${Date.now()}`;
      async function inbound(messageId: string): Promise<string> {
        const before = grokPosts.length;
        const signed = await signedEncryptedBody({
          plaintext: messagePlaintext({ messageId, chatType: "p2p", text: "real-path" }),
        });
        const response = await worker.fetch(`${workerOrigin(worker)}/feishu/pilot-jiang-sicheng/events`, {
          method: "POST",
          headers: signed.headers,
          body: signed.body,
        });
        expect(response.status).toBe(200);
        const posted = JSON.parse(grokPosts[before] ?? "{}") as { relay_capability?: string; feishu?: { message_id?: string } };
        expect(posted.feishu?.message_id).toBe(messageId);
        return posted.relay_capability ?? "";
      }

      const capabilityA = await inbound(`om_bodya${stamp}`);
      freshHits();
      const replyShifted = await asWu.callTool({
        name: "feishu_send_reply",
        arguments: { relay_capability: capabilityA, text: "reply-by-capability", mcp_bearer: WU_BEARER },
      });
      expect(JSON.parse(toolText(replyShifted))).toMatchObject({ ok: true, dryRun: false });
      expect(toolText(replyShifted)).not.toContain(WU_BEARER);
      const replyHits = freshHits();
      expect(tokenApps(replyHits).length).toBeGreaterThan(0);
      expect(tokenApps(replyHits).every((appId) => appId === JIANG_APP)).toBe(true);
      expect(replyHits.some((hit) => hit.url?.includes(`/messages/om_bodya${stamp}/reply`) && hit.body.includes("reply-by-capability"))).toBe(true);
      expect(replyHits.some((hit) => hit.body.includes(WU_SECRET))).toBe(false);

      const capabilityB = await inbound(`om_bodyb${stamp}`);
      freshHits();
      const replyPlain = await asJiang.callTool({
        name: "feishu_send_reply",
        arguments: { relay_capability: capabilityB, text: "reply-normal" },
      });
      expect(JSON.parse(toolText(replyPlain))).toMatchObject({ ok: true, dryRun: false });
      const plainHits = freshHits();
      expect(tokenApps(plainHits).length).toBeGreaterThan(0);
      expect(tokenApps(plainHits).every((appId) => appId === JIANG_APP)).toBe(true);
      expect(plainHits.some((hit) => hit.url?.includes(`/messages/om_bodyb${stamp}/reply`) && hit.body.includes("reply-normal"))).toBe(true);

      expect(seen.every((hit) => !hit.body.includes(SHARED) && !hit.body.includes(WU_BEARER))).toBe(true);
      await asJiang.close();
      await asWu.close();
    } finally {
      await worker.stop();
      await feishu.close();
      await grok.close();
      rmSync(persistTo, { recursive: true, force: true });
    }
  });
});
