/**
 * Workerd simulation of Feishu reply. The mock is local; this is not a real Feishu call.
 */
import http from "node:http";
import { unstable_dev } from "wrangler";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Unstable_DevWorker } from "wrangler";
import { messagePlaintext, signedEncryptedBody } from "./feishu-fixtures";
import { connectMcpClient, workerOrigin } from "./worker-mcp-helpers";

const BEARER = "test-mcp-bearer-secret-32chars";
const SECRET = "vitest-app-secret-value";
const TOKEN = "t-vitest-token";

function listen(handler: http.RequestListener): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

describe("feishu egress workerd simulation", () => {
  it("dry-run makes no token or reply request", async () => {
    let hits = 0;
    const feishu = await listen((req, res) => {
      hits += 1;
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
      void req;
    });
    const worker = await unstable_dev("src/index.ts", {
      config: "wrangler.vitest.toml",
      local: true,
      experimental: { disableExperimentalWarning: true },
      vars: {
        RELAY_DRY_RUN: "true",
        PILOT_FEISHU_DOMAIN: feishu.origin,
        PILOT_FEISHU_APP_ID: "cli_vitestnotarealapp",
        PILOT_FEISHU_APP_SECRET: SECRET,
      },
    });
    try {
      const ingress = await worker.fetch(`${workerOrigin(worker)}/pilot/synthetic-ingress`, {
        method: "POST",
        headers: { Authorization: `Bearer ${BEARER}`, "content-type": "application/json" },
        body: JSON.stringify({
          message_id: `pilot_syn_dry_${Date.now()}`,
          chat_id: "oc_pilot_syn_dry",
          sender_open_id: "ou_pilot_syn_u",
          text: "dry",
        }),
      });
      const inbound = (await ingress.json()) as { relay_capability: string };
      const client = await connectMcpClient(worker, BEARER, "egress-dry");
      const call = await client.callTool({
        name: "feishu_send_reply",
        arguments: { relay_capability: inbound.relay_capability, text: "should-not-send" },
      });
      await client.close();
      const block = call.content?.find((item) => item.type === "text");
      expect(block?.type).toBe("text");
      if (block?.type === "text") {
        const parsed = JSON.parse(block.text) as { ok: boolean; suppressed?: string; dryRun?: boolean };
        expect(parsed.ok).toBe(true);
        expect(parsed.suppressed).toBe("feishu_egress_disabled");
        expect(parsed.dryRun).toBe(true);
        expect(block.text).not.toContain(SECRET);
      }
      expect(hits).toBe(0);
    } finally {
      await worker.stop();
      await feishu.close();
    }
  });

  it("replies once to the inbound message id and dedups inside workerd", async () => {
    const seen: Array<{ url?: string; method?: string; body: string; authorization: string }> = [];
    let grokBody = "";
    const feishu = await listen(async (req, res) => {
      const body = await readBody(req);
      seen.push({
        url: req.url,
        method: req.method,
        body,
        authorization: String(req.headers.authorization ?? ""),
      });
      if (req.url?.includes("tenant_access_token")) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ code: 0, tenant_access_token: TOKEN, expire: 7200 })
        );
        return;
      }
      if (req.method === "DELETE" && req.url?.includes("/reactions/")) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ code: 0, msg: "success", data: {} })
        );
        return;
      }
      if (req.url?.includes("/reactions")) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ code: 0, msg: "success", data: { reaction_id: "react_workerd_01" } })
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ code: 0, msg: "success", data: { message_id: "om_createdbymock01" } })
      );
    });
    const grok = await listen(async (req, res) => {
      grokBody = await readBody(req);
      res.writeHead(200).end("ok");
    });
    const worker = await unstable_dev("src/index.ts", {
      config: "wrangler.vitest-feishu-ingress.toml",
      local: true,
      experimental: { disableExperimentalWarning: true },
      vars: {
        RELAY_DRY_RUN: "false",
        RELAY_GROK_DISPATCH_LIVE: "true",
        RELAY_FEISHU_EGRESS_LIVE: "true",
        RELAY_LIVE_UNTIL_MS: "4102444800000",
        ENABLE_PILOT_SYNTHETIC_INGRESS: "false",
        PILOT_FEISHU_APP_SECRET: SECRET,
        PILOT_FEISHU_DOMAIN: feishu.origin,
        PILOT_GROK_WEBHOOK_URL: `${grok.origin}/routine`,
        PILOT_GROK_WEBHOOK_BEARER: "whsec_vitest_only",
      },
    });
    const messageId = `om_wd${Date.now()}`;
    try {
      const started = performance.now();
      const signed = await signedEncryptedBody({
        plaintext: messagePlaintext({ messageId, chatType: "p2p", text: "real-path" }),
      });
      const ingress = await worker.fetch(`${workerOrigin(worker)}/feishu/pilot-jiang-sicheng/events`, {
        method: "POST",
        headers: signed.headers,
        body: signed.body,
      });
      expect(ingress.status).toBe(200);
      const dispatched = (await ingress.json()) as { action?: string };
      expect(dispatched.action).toBe("dispatched");
      const grokJson = JSON.parse(grokBody) as { relay_capability: string; feishu: { message_id: string } };
      expect(grokJson.feishu.message_id).toBe(messageId);
      const early = seen.filter((hit) => hit.method === "POST" && hit.url?.includes("/reactions"));
      expect(early).toHaveLength(1);
      expect(early[0]?.body).toContain("Status_PrivateMessage");
      expect(early[0]?.body).not.toContain("已收到，正在思考");

      const client = await connectMcpClient(worker, BEARER, "egress-live");
      const call = await client.callTool({
        name: "feishu_send_reply",
        arguments: { relay_capability: grokJson.relay_capability, text: "mock reply" },
      });
      const again = await client.callTool({
        name: "feishu_send_reply",
        arguments: { relay_capability: grokJson.relay_capability, text: "mock reply again" },
      });
      await client.close();
      const elapsedMs = performance.now() - started;
      console.log(`FEISHU_EGRESS_ELAPSED_MS workerd_reply ${elapsedMs.toFixed(3)}`);

      const first = call.content?.find((item) => item.type === "text");
      const second = again.content?.find((item) => item.type === "text");
      expect(first?.type).toBe("text");
      if (first?.type === "text") {
        const parsed = JSON.parse(first.text) as { ok: boolean; dryRun?: boolean };
        expect(parsed.ok).toBe(true);
        expect(parsed.dryRun).toBe(false);
        expect(first.text).not.toContain(TOKEN);
        expect(first.text).not.toContain(SECRET);
        expect(first.text).not.toContain("mock reply");
      }
      if (second?.type === "text") {
        const parsed = JSON.parse(second.text) as { ok: boolean; duplicate?: boolean };
        expect(parsed.ok).toBe(true);
        expect(parsed.duplicate).toBe(true);
      }
      const replies = seen.filter((hit) => hit.method === "POST" && hit.url?.includes("/reply"));
      const reactions = seen.filter((hit) => hit.method === "POST" && hit.url?.includes("/reactions"));
      const deletes = seen.filter((hit) => hit.method === "DELETE" && hit.url?.includes("/reactions/"));
      const edits = seen.filter((hit) => hit.method === "PUT");
      const tokens = seen.filter((hit) => hit.url?.includes("tenant_access_token"));
      expect(tokens.length).toBeGreaterThanOrEqual(1);
      expect(reactions).toHaveLength(1);
      expect(replies).toHaveLength(1);
      expect(deletes).toHaveLength(1);
      expect(edits).toHaveLength(0);
      expect(reactions[0]?.url).toContain(`/im/v1/messages/${messageId}/reactions`);
      expect(reactions[0]?.body).toContain("Status_PrivateMessage");
      expect(replies[0]?.url).toContain(`/im/v1/messages/${messageId}/reply`);
      expect(replies[0]?.body).toContain("mock reply");
      expect(deletes[0]?.url).toContain(`/im/v1/messages/${messageId}/reactions/react_workerd_01`);
      expect(JSON.stringify(seen)).not.toContain("已收到，正在思考");
      expect(replies[0]?.body).not.toContain("oc_");
      expect(elapsedMs).toBeLessThan(5000);
    } finally {
      await worker.stop();
      await feishu.close();
      await grok.close();
    }
  });
});