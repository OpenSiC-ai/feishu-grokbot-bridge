import http from "node:http";
import { unstable_dev } from "wrangler";
import { connectMcpClient, uniquePilotMessageId, workerOrigin } from "./worker-mcp-helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Unstable_DevWorker } from "wrangler";

const BEARER = "test-mcp-bearer-secret-32chars";

async function startGrokMock(): Promise<{
  url: string;
  getPostCount: () => number;
  close: () => Promise<void>;
}> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "POST") {
      hits++;
      res.writeHead(200).end("ok");
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/routine`,
    getPostCount: () => hits,
    close: async () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe("worker runtime env matrix (unstable_dev)", () => {
  describe("ingress off", () => {
    let worker: Unstable_DevWorker;
    beforeAll(async () => {
      worker = await unstable_dev("src/index.ts", {
        config: "wrangler.vitest-ingress-off.toml",
        local: true,
        experimental: { disableExperimentalWarning: true },
      });
    }, 120_000);
    afterAll(async () => worker?.stop());

    it("404 synthetic ingress when disabled", async () => {
      const res = await worker.fetch(`${workerOrigin(worker)}/pilot/synthetic-ingress`, {
        method: "POST",
        headers: { Authorization: `Bearer ${BEARER}`, "content-type": "application/json" },
        body: JSON.stringify({
          message_id: uniquePilotMessageId("off"),
          chat_id: "oc_pilot_syn_off",
          sender_open_id: "ou_pilot_syn_u",
          text: "off",
        }),
      });
      expect(res.status).toBe(404);
    });
  });

  describe("TTL expiry", () => {
    let worker: Unstable_DevWorker;
    beforeAll(async () => {
      worker = await unstable_dev("src/index.ts", {
        config: "wrangler.vitest-ttl.toml",
        local: true,
        experimental: { disableExperimentalWarning: true },
      });
    }, 120_000);
    afterAll(async () => worker?.stop());

    it("expires capability in D1", async () => {
      const ingress = await worker.fetch(`${workerOrigin(worker)}/pilot/synthetic-ingress`, {
        method: "POST",
        headers: { Authorization: `Bearer ${BEARER}`, "content-type": "application/json" },
        body: JSON.stringify({
          message_id: uniquePilotMessageId("ttl"),
          chat_id: "oc_pilot_syn_ttl",
          sender_open_id: "ou_pilot_syn_u",
          text: "ttl",
        }),
      });
      expect(ingress.status).toBe(200);
      const inbound = (await ingress.json()) as { correlation_id: string; relay_capability: string; action: string };
      expect(inbound.action).toBe("dispatched");
      await new Promise((r) => setTimeout(r, 15));
      const receipt = await worker.fetch(
        `${workerOrigin(worker)}/pilot/receipt/status?correlation_id=${encodeURIComponent(inbound.correlation_id)}`,
        { headers: { Authorization: `Bearer ${BEARER}` } }
      );
      expect(receipt.status).toBe(404);

      const client = await connectMcpClient(worker, BEARER, "ttl");
      const call = await client.callTool({
        name: "feishu_send_reply",
        arguments: { relay_capability: inbound.relay_capability, text: "late" },
      });
      expect(call.isError).toBe(true);
      await client.close();
    });
  });

  describe("Feishu egress on denied on Workers", () => {
    let worker: Unstable_DevWorker;
    beforeAll(async () => {
      worker = await unstable_dev("src/index.ts", {
        config: "wrangler.vitest-feishu-on.toml",
        local: true,
        experimental: { disableExperimentalWarning: true },
      });
    }, 120_000);
    afterAll(async () => worker?.stop());

    it("fail-closes when live egress has no real app id or secret", async () => {
      const ingress = await worker.fetch(`${workerOrigin(worker)}/pilot/synthetic-ingress`, {
        method: "POST",
        headers: { Authorization: `Bearer ${BEARER}`, "content-type": "application/json" },
        body: JSON.stringify({
          message_id: uniquePilotMessageId("feishu"),
          chat_id: "oc_pilot_syn_feishu_ud",
          sender_open_id: "ou_pilot_syn_u",
          text: "feishu-on",
        }),
      });
      expect(ingress.status).toBe(200);
      const inbound = (await ingress.json()) as { relay_capability: string; action: string };
      expect(inbound.action).toBe("dispatched");
      const client = await connectMcpClient(worker, BEARER, "feishu-on");
      const call = await client.callTool({
        name: "feishu_send_reply",
        arguments: { relay_capability: inbound.relay_capability, text: "live?" },
      });
      expect(call.isError).toBe(true);
      const block = call.content?.find((c) => c.type === "text");
      if (block?.type === "text") {
        expect(JSON.parse(block.text).error).toBe("feishu_egress_not_configured");
      }
      await client.close();
    });
  });

  describe("Grok dispatch live with outbound stub", () => {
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

    it("POSTs Grok once and dedupes concurrent MCP replies", async () => {
      const ingress = await worker.fetch(`${workerOrigin(worker)}/pilot/synthetic-ingress`, {
        method: "POST",
        headers: { Authorization: `Bearer ${BEARER}`, "content-type": "application/json" },
        body: JSON.stringify({
          message_id: uniquePilotMessageId("grokdedup"),
          chat_id: "oc_pilot_syn_grok",
          sender_open_id: "ou_pilot_syn_u",
          text: "grok-live",
        }),
      });
      expect(ingress.status).toBe(200);
      const inbound = (await ingress.json()) as {
        relay_capability: string;
        grok_dispatch_live: boolean;
        action: string;
      };
      expect(inbound.action).toBe("dispatched");
      expect(inbound.grok_dispatch_live).toBe(true);
      expect(grokMock.getPostCount()).toBe(1);

      const client = await connectMcpClient(worker, BEARER, "grok");
      const [a, b] = await Promise.all([
        client.callTool({
          name: "feishu_send_reply",
          arguments: { relay_capability: inbound.relay_capability, text: "a" },
        }),
        client.callTool({
          name: "feishu_send_reply",
          arguments: { relay_capability: inbound.relay_capability, text: "b" },
        }),
      ]);
      const parsed = [a, b].map((c) => {
        const t = c.content?.find((x) => x.type === "text");
        return t?.type === "text" ? JSON.parse(t.text) : {};
      }) as Array<{ ok?: boolean; duplicate?: boolean }>;
      expect(parsed.filter((p) => p.ok && !p.duplicate).length).toBe(1);
      expect(grokMock.getPostCount()).toBe(1);
      await client.close();
    });
  });
});