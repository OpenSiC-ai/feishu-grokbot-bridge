/**
 * Workers runtime tests via wrangler unstable_dev (workerd/miniflare), not Node HTTP mock.
 */
import http from "node:http";
import { unstable_dev } from "wrangler";
import { connectMcpClient, uniquePilotMessageId, workerOrigin } from "./worker-mcp-helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Unstable_DevWorker } from "wrangler";

const BEARER = "test-mcp-bearer-secret-32chars";

async function startGrokMock(): Promise<{ url: string; getPostCount: () => number; close: () => Promise<void> }> {
  let posts = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "POST") {
      posts++;
      res.writeHead(200).end("ok");
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/routine`,
    getPostCount: () => posts,
    close: async () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe("worker runtime (unstable_dev + D1)", () => {
  let worker: Unstable_DevWorker;
  let grokMock: Awaited<ReturnType<typeof startGrokMock>>;

  beforeAll(async () => {
    grokMock = await startGrokMock();
    worker = await unstable_dev("src/index.ts", {
      config: "wrangler.vitest.toml",
      local: true,
      experimental: { disableExperimentalWarning: true },
      vars: { PILOT_GROK_WEBHOOK_URL: grokMock.url },
    });
  }, 120_000);

  afterAll(async () => {
    await worker?.stop();
    await grokMock?.close();
  });

  it("fail-closes Feishu events when ingress secrets are absent", async () => {
    const health = await worker.fetch(`${workerOrigin(worker)}/healthz`);
    const healthJson = (await health.json()) as {
      feishu_crypto_ingress: { status: string; live_feishu_verified: boolean; blockers: string[] };
      feishu_bindings: Array<{ binding_id: string; feishu_crypto_ingress: { status: string } }>;
    };
    expect(healthJson.feishu_crypto_ingress.status).toBe("fail_closed");
    expect(healthJson.feishu_crypto_ingress.live_feishu_verified).toBe(false);
    expect(healthJson.feishu_crypto_ingress.blockers).toContain("PILOT_FEISHU_ENCRYPT_KEY");
    expect(healthJson.feishu_crypto_ingress.blockers).toContain("PILOT_FEISHU_VERIFICATION_TOKEN");
    expect(healthJson.feishu_bindings).toHaveLength(1);
    expect(healthJson.feishu_bindings[0]?.binding_id).toBe("pilot-jiang-sicheng");
    expect(healthJson.feishu_bindings[0]?.feishu_crypto_ingress.status).toBe("fail_closed");

    const res = await worker.fetch(`${workerOrigin(worker)}/feishu/pilot-jiang-sicheng/events`, { method: "POST" });
    expect(res.status).toBe(503);
    const json = (await res.json()) as { error: string };
    expect(json.error).toBe("feishu_ingress_fail_closed");
  });

  it("MCP auth, ingress, Grok stub, D1 receipt by correlation_id, MCP call", async () => {
    const badMcp = await worker.fetch(`${workerOrigin(worker)}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(badMcp.status).toBe(401);

    const scopeFail = await worker.fetch(`${workerOrigin(worker)}/pilot/synthetic-ingress`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${BEARER}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message_id: uniquePilotMessageId("scope"),
        chat_id: "oc_pilot_syn_ud",
        sender_open_id: "ou_pilot_syn_u",
        text: "https://evil.test/x",
      }),
    });
    expect(scopeFail.status).toBe(400);

    const bindingTamper = await worker.fetch(`${workerOrigin(worker)}/pilot/synthetic-ingress`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${BEARER}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        binding_id: "other-binding",
        message_id: uniquePilotMessageId("bind"),
        chat_id: "oc_pilot_syn_ud",
        sender_open_id: "ou_pilot_syn_u",
        text: "tamper",
      }),
    });
    expect(bindingTamper.status).toBe(400);

    const ingress = await worker.fetch(`${workerOrigin(worker)}/pilot/synthetic-ingress`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${BEARER}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message_id: uniquePilotMessageId("mcp"),
        chat_id: "oc_pilot_syn_ud",
        sender_open_id: "ou_pilot_syn_u",
        text: "unstable dev path",
      }),
    });
    expect(ingress.status).toBe(200);
    const inbound = (await ingress.json()) as {
      action: string;
      correlation_id: string;
      relay_capability: string;
      grok_dispatch_live: boolean;
    };
    expect(inbound.action).toBe("dispatched");
    expect(inbound.grok_dispatch_live).toBe(true);

    const capUrl = await worker.fetch(
      `${workerOrigin(worker)}/pilot/receipt/status?capability=${encodeURIComponent(inbound.relay_capability)}`,
      { headers: { Authorization: `Bearer ${BEARER}` } }
    );
    expect(capUrl.status).toBe(400);

    const receipt = await worker.fetch(
      `${workerOrigin(worker)}/pilot/receipt/status?correlation_id=${encodeURIComponent(inbound.correlation_id)}`,
      { headers: { Authorization: `Bearer ${BEARER}` } }
    );
    const receiptText = await receipt.text();
    expect(receipt.status).toBe(200);
    expect(receiptText).not.toContain(inbound.relay_capability);
    expect(receiptText).not.toContain(BEARER);

    const client = await connectMcpClient(worker, BEARER, "unstable-dev-mcp");
    const init = client.getServerVersion();
    expect(init).toBeTruthy();
    const tools = await client.listTools();
    expect(tools.tools.some((t) => t.name === "feishu_send_reply")).toBe(true);
    expect(grokMock.getPostCount()).toBe(1);
    const call = await client.callTool({
      name: "feishu_send_reply",
      arguments: { relay_capability: inbound.relay_capability, text: "reply" },
    });
    expect(call.isError).not.toBe(true);
    await client.close();
  });

  it("rejects ingress without bearer", async () => {
    const res = await worker.fetch(`${workerOrigin(worker)}/pilot/synthetic-ingress`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message_id: "pilot_syn_nobearer",
        chat_id: "oc_pilot_syn_ud",
        sender_open_id: "ou_pilot_syn_u",
        text: "no auth",
      }),
    });
    expect(res.status).toBe(401);
  });
});