/**
 * Worker HTTP entry with two Feishu apps. The mock servers are local.
 * This shows the worker's route, conversation key, and capability binding.
 * It does not show that the Grok routine stores prior_turns as its own memory.
 */
import http from "node:http";
import { unstable_dev } from "wrangler";
import { describe, expect, it } from "vitest";
import { messagePlaintext, signedEncryptedBody } from "./feishu-fixtures";
import { connectMcpClient, workerOrigin } from "./worker-mcp-helpers";

const BEARER = "test-mcp-bearer-secret-32chars";
const GROK_BOT = "3d97dad9-8a42-4cce-8c47-45d2bb72906d";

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

describe("worker entry isolates two feishu apps", () => {
  it("keeps group thread context and capabilities on their own app", async () => {
    const grokPosts: Array<{ url?: string; body: string }> = [];
    const feishuHits: Array<{ url?: string; body: string }> = [];
    const feishu = await listen(async (req, res) => {
      feishuHits.push({ url: req.url, body: await readBody(req) });
      if (req.url?.includes("tenant_access_token")) {
        const appId = JSON.parse(feishuHits.at(-1)!.body).app_id as string;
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
          JSON.stringify({ code: 0, data: { reaction_id: `react${String(feishuHits.length).padStart(8, "0")}` } })
        );
        return;
      }
      const created = `om_ack${String(feishuHits.length).padStart(8, "0")}`;
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ code: 0, data: { message_id: created } })
      );
    });
    const grok = await listen(async (req, res) => {
      grokPosts.push({ url: req.url, body: await readBody(req) });
      res.writeHead(200).end("ok");
    });

    const document = {
      schema: "opensic.feishu_connector/v1",
      bindings: [
        {
          binding_id: "entry-a",
          grok_bot_id: GROK_BOT,
          feishu_app_id: "cli_entryaapp",
          feishu_domain: feishu.origin,
          bot_open_id: "ou_entryabotone",
          event_path: "/feishu/entry-a/events",
          secret_env: {
            app_secret: "APP_SECRET_A",
            encrypt_key: "ENCRYPT_KEY_A",
            verification_token: "VERIFY_TOKEN_A",
            grok_webhook_url: "WEBHOOK_URL_A",
            grok_webhook_bearer: "WEBHOOK_BEARER_A",
          },
        },
        {
          binding_id: "entry-b",
          grok_bot_id: GROK_BOT,
          feishu_app_id: "cli_entrybapp",
          feishu_domain: feishu.origin,
          bot_open_id: "ou_entrybbottwo",
          event_path: "/feishu/entry-b/events",
          secret_env: {
            app_secret: "APP_SECRET_B",
            encrypt_key: "ENCRYPT_KEY_B",
            verification_token: "VERIFY_TOKEN_B",
            grok_webhook_url: "WEBHOOK_URL_B",
            grok_webhook_bearer: "WEBHOOK_BEARER_B",
          },
        },
      ],
    };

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
        RELAY_BINDINGS_JSON: JSON.stringify(document),
        APP_SECRET_A: "secret-entry-a",
        ENCRYPT_KEY_A: "encrypt-key-entry-a",
        VERIFY_TOKEN_A: "verify-token-entry-a",
        WEBHOOK_URL_A: `${grok.origin}/grok/a`,
        WEBHOOK_BEARER_A: "bearer-entry-a",
        APP_SECRET_B: "secret-entry-b",
        ENCRYPT_KEY_B: "encrypt-key-entry-b",
        VERIFY_TOKEN_B: "verify-token-entry-b",
        WEBHOOK_URL_B: `${grok.origin}/grok/b`,
        WEBHOOK_BEARER_B: "bearer-entry-b",
      },
    });

    const stamp = `${Date.now()}`;
    async function post(binding: "entry-a" | "entry-b", plaintext: unknown, encryptKey: string) {
      const signed = await signedEncryptedBody({ plaintext, encryptKey });
      const response = await worker.fetch(`${workerOrigin(worker)}/feishu/${binding}/events`, {
        method: "POST",
        headers: signed.headers,
        body: signed.body,
      });
      expect(response.status).toBe(200);
      return response.json() as Promise<{ action?: string }>;
    }

    try {
      const first = await post(
        "entry-a",
        messagePlaintext({
          messageId: `om_threadA1${stamp}`,
          chatType: "group",
          chatId: `oc_group_${stamp}`,
          rootId: `om_root_one_${stamp}`,
          text: "alpha",
          appId: "cli_entryaapp",
          token: "verify-token-entry-a",
          mentionOpenIds: ["ou_entryabotone"],
        }),
        "encrypt-key-entry-a"
      );
      const second = await post(
        "entry-a",
        messagePlaintext({
          messageId: `om_threadA2${stamp}`,
          chatType: "group",
          chatId: `oc_group_${stamp}`,
          rootId: `om_root_one_${stamp}`,
          text: "beta",
          appId: "cli_entryaapp",
          token: "verify-token-entry-a",
          mentionOpenIds: ["ou_entryabotone"],
        }),
        "encrypt-key-entry-a"
      );
      const otherThread = await post(
        "entry-a",
        messagePlaintext({
          messageId: `om_threadA3${stamp}`,
          chatType: "group",
          chatId: `oc_group_${stamp}`,
          rootId: `om_root_two_${stamp}`,
          text: "gamma",
          appId: "cli_entryaapp",
          token: "verify-token-entry-a",
          mentionOpenIds: ["ou_entryabotone"],
        }),
        "encrypt-key-entry-a"
      );
      const otherApp = await post(
        "entry-b",
        messagePlaintext({
          messageId: `om_threadB1${stamp}`,
          chatType: "group",
          chatId: `oc_group_${stamp}`,
          rootId: `om_root_one_${stamp}`,
          text: "delta",
          appId: "cli_entrybapp",
          token: "verify-token-entry-b",
          mentionOpenIds: ["ou_entrybbottwo"],
        }),
        "encrypt-key-entry-b"
      );
      expect([first.action, second.action, otherThread.action, otherApp.action]).toEqual([
        "dispatched",
        "dispatched",
        "dispatched",
        "dispatched",
      ]);

      const bodies = grokPosts.map((posting) => JSON.parse(posting.body) as {
        binding_id: string;
        grok_bot_id: string;
        feishu: { app_id: string; chat_id: string; chat_kind: string; message_id: string };
        message: { text: string; prior_turns?: string[] };
        relay_capability: string;
      });
      expect(grokPosts.map((posting) => posting.url)).toEqual(["/grok/a", "/grok/a", "/grok/a", "/grok/b"]);
      expect(bodies.map((body) => body.binding_id)).toEqual(["entry-a", "entry-a", "entry-a", "entry-b"]);
      expect(bodies.every((body) => body.grok_bot_id === GROK_BOT)).toBe(true);
      expect(bodies[1]?.message.prior_turns).toEqual(["user:alpha"]);
      expect(bodies[2]?.message.prior_turns).toBeUndefined();
      expect(bodies[3]?.message.prior_turns).toBeUndefined();
      expect(bodies[3]?.feishu.app_id).toBe("cli_entrybapp");

      const client = await connectMcpClient(worker, BEARER, "multibinding");
      await client.callTool({
        name: "feishu_send_reply",
        arguments: { relay_capability: bodies[1]!.relay_capability, text: "reply-a" },
      });
      await client.callTool({
        name: "feishu_send_reply",
        arguments: { relay_capability: bodies[3]!.relay_capability, text: "reply-b" },
      });
      await client.close();

      const tokens = feishuHits.filter((hit) => hit.url?.includes("tenant_access_token"));
      const replies = feishuHits.filter((hit) => hit.url?.includes("/reply"));
      const answers = replies.filter((hit) => hit.body.includes("reply-a") || hit.body.includes("reply-b"));
      expect(feishuHits.some((hit) => hit.body.includes("Status_PrivateMessage"))).toBe(true);
      expect(feishuHits.some((hit) => hit.body.includes("已收到，正在思考"))).toBe(false);
      expect(answers.map((hit) => JSON.parse(hit.body).content)).toEqual([
        JSON.stringify({ text: "reply-a" }),
        JSON.stringify({ text: "reply-b" }),
      ]);
      expect(tokens.some((hit) => hit.body.includes("secret-entry-a"))).toBe(true);
      expect(tokens.some((hit) => hit.body.includes("secret-entry-b"))).toBe(true);
      expect(JSON.stringify(answers[0])).not.toContain("reply-b");
      expect(JSON.stringify(answers[1])).not.toContain("secret-entry-a");
    } finally {
      await worker.stop();
      await feishu.close();
      await grok.close();
    }
  });
});
