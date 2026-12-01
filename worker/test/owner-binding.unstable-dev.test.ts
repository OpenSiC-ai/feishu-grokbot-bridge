/**
 * workerd: owner code is issued by MCP and consumed on p2p ingress.
 * Fixtures only. These strings are not production secrets or live codes.
 */
import { execFileSync } from "node:child_process";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_dev } from "wrangler";
import { describe, expect, it } from "vitest";
import { FEISHU_FIXTURE, messagePlaintext, signedEncryptedBody } from "./feishu-fixtures";
import { connectMcpClient, workerOrigin } from "./worker-mcp-helpers";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const WRANGLER = path.join(ROOT, "node_modules/wrangler/bin/wrangler.js");
const CONFIG = "wrangler.vitest-feishu-ingress.toml";
const SHARED = "test-mcp-bearer-secret-32chars";
const BAD_BEARER = "fixture-bad-mcp-bearer-32ch";
const APP_SECRET = "vitest-app-secret-value";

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

describe("binding owner inside workerd", () => {
  it("issues a code, binds it from p2p only, and sets from_owner", async () => {
    const seen: Hit[] = [];
    const grokPosts: string[] = [];
    const feishu = await listen(async (req, res) => {
      const body = await readBody(req);
      seen.push({ url: req.url, body });
      if (req.url?.includes("tenant_access_token")) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ code: 0, tenant_access_token: "t-fixture", expire: 7200 })
        );
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ code: 0, data: { items: [], has_more: false } })
        );
        return;
      }
      if (req.url?.includes("/reactions")) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ code: 0, data: { reaction_id: "react_owner0001" } })
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ code: 0, data: { message_id: "om_createdbymock01" } })
      );
    });
    const grok = await listen(async (req, res) => {
      grokPosts.push(await readBody(req));
      res.writeHead(200).end("ok");
    });
    const persistTo = mkdtempSync(path.join(os.tmpdir(), "relay-owner-"));
    execFileSync(
      process.execPath,
      [WRANGLER, "d1", "migrations", "apply", "RELAY_DB", "--local", "--persist-to", persistTo, "--config", CONFIG, "--force"],
      { cwd: ROOT, encoding: "utf8" }
    );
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
        PILOT_FEISHU_APP_SECRET: APP_SECRET,
        PILOT_GROK_WEBHOOK_URL: `${grok.origin}/routine`,
      },
    });

    async function inbound(args: {
      messageId: string;
      chatType: "p2p" | "group";
      text: string;
      senderOpenId?: string;
      mention?: boolean;
    }): Promise<{ status: number; body: string }> {
      const signed = await signedEncryptedBody({
        plaintext: messagePlaintext({
          messageId: args.messageId,
          chatType: args.chatType,
          text: args.text,
          senderOpenId: args.senderOpenId,
          mentionOpenIds: args.mention ? [FEISHU_FIXTURE.botOpenId] : undefined,
        }),
      });
      const response = await worker.fetch(`${workerOrigin(worker)}/feishu/pilot-jiang-sicheng/events`, {
        method: "POST",
        headers: signed.headers,
        body: signed.body,
      });
      return { status: response.status, body: await response.text() };
    }

    try {
      const client = await connectMcpClient(worker, SHARED, "workerd-owner");
      const bad = await client.callTool({
        name: "feishu_owner_code",
        arguments: { mcp_bearer: BAD_BEARER },
      });
      expect(JSON.parse(toolText(bad))).toEqual({ ok: false, error: "invalid_mcp_bearer" });
      expect(toolText(bad)).not.toContain(BAD_BEARER);

      const issued = JSON.parse(
        toolText(await client.callTool({ name: "feishu_owner_code", arguments: { mcp_bearer: SHARED } }))
      ) as { ok: boolean; code: string; still_valid: boolean };
      expect(issued.ok).toBe(true);
      expect(issued.code).toMatch(/^[0-9]{6}$/);
      expect(issued.still_valid).toBe(false);
      const repeated = JSON.parse(
        toolText(await client.callTool({ name: "feishu_owner_code", arguments: { mcp_bearer: SHARED } }))
      ) as { code: string; still_valid: boolean };
      expect(repeated).toMatchObject({ code: issued.code, still_valid: true });

      const beforeGroup = grokPosts.length;
      const grouped = await inbound({
        messageId: "om_ownerworkergroup1",
        chatType: "group",
        text: issued.code,
        mention: true,
      });
      expect(grouped.status).toBe(200);
      expect(grokPosts.length).toBe(beforeGroup + 1);
      expect(JSON.parse(grokPosts.at(-1) ?? "{}")).toMatchObject({ from_owner: false });

      const beforeWrong = grokPosts.length;
      const wrong = await inbound({
        messageId: "om_ownerworkerwrong01",
        chatType: "p2p",
        text: String((Number(issued.code) + 1) % 1_000_000).padStart(6, "0"),
      });
      expect(wrong.status).toBe(200);
      expect(JSON.parse(wrong.body)).toMatchObject({ ok: true, action: "consumed" });
      expect(grokPosts.length).toBe(beforeWrong);
      expect(wrong.body).not.toContain(issued.code);

      const beforeBind = grokPosts.length;
      const bound = await inbound({ messageId: "om_ownerworkerbind001", chatType: "p2p", text: issued.code });
      expect(bound.status).toBe(200);
      expect(JSON.parse(bound.body)).toMatchObject({ ok: true, action: "consumed", detail: "owner_bound" });
      expect(grokPosts.length).toBe(beforeBind);
      const reply = seen.filter((hit) => hit.url?.includes("/reply") && hit.body.includes("已记下绑定所有者"));
      expect(reply.length).toBeGreaterThan(0);
      expect(seen.every((hit) => !hit.body.includes(issued.code))).toBe(true);

      const hello = await inbound({ messageId: "om_ownerworkerhello01", chatType: "p2p", text: "你好" });
      expect(hello.status).toBe(200);
      expect(JSON.parse(grokPosts.at(-1) ?? "{}")).toMatchObject({ from_owner: true });

      const other = await inbound({
        messageId: "om_ownerworkerhello02",
        chatType: "p2p",
        text: "别人",
        senderOpenId: FEISHU_FIXTURE.otherOpenId,
      });
      expect(other.status).toBe(200);
      expect(JSON.parse(grokPosts.at(-1) ?? "{}")).toMatchObject({ from_owner: false });

      const quiet = JSON.parse(toolText(await client.callTool({ name: "feishu_owner_code", arguments: { mcp_bearer: SHARED } })));
      expect(quiet).toEqual({ ok: true, owner_bound: true, code_issued: false });

      const rotated = JSON.parse(
        toolText(
          await client.callTool({
            name: "feishu_owner_code",
            arguments: { mcp_bearer: SHARED, replace_owner: true },
          })
        )
      ) as { ok: boolean; code: string; still_valid: boolean };
      expect(rotated.ok).toBe(true);
      expect(rotated.still_valid).toBe(false);
      expect(rotated.code).not.toBe(issued.code);

      const rebound = await inbound({
        messageId: "om_ownerworkerrebind1",
        chatType: "p2p",
        text: rotated.code,
        senderOpenId: FEISHU_FIXTURE.otherOpenId,
      });
      expect(JSON.parse(rebound.body)).toMatchObject({ action: "consumed", detail: "owner_bound" });
      await inbound({
        messageId: "om_ownerworkerhello03",
        chatType: "p2p",
        text: "换好了",
        senderOpenId: FEISHU_FIXTURE.otherOpenId,
      });
      expect(JSON.parse(grokPosts.at(-1) ?? "{}")).toMatchObject({ from_owner: true });
      await inbound({ messageId: "om_ownerworkerhello04", chatType: "p2p", text: "原来的人" });
      expect(JSON.parse(grokPosts.at(-1) ?? "{}")).toMatchObject({ from_owner: false });
      expect(seen.every((hit) => !hit.body.includes(rotated.code) && !hit.body.includes(SHARED) && !hit.body.includes(BAD_BEARER))).toBe(
        true
      );

      await client.close();
    } finally {
      await worker.stop();
      await feishu.close();
      await grok.close();
      rmSync(persistTo, { recursive: true, force: true });
    }
  });
});
