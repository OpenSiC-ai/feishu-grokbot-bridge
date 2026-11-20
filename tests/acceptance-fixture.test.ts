import http from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRelayHttpServer } from "../src/http/relay-server.js";
import { MemoryRelayStore } from "../src/store/memory-store.js";
import { loadTestConfig } from "./helpers.js";

const BEARER = "test-mcp-bearer-secret-32chars";

describe("acceptance pilot inbound fixture", () => {
  let port: number;
  let server: http.Server;
  const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));

  beforeAll(async () => {
    vi.stubGlobal("fetch", fetchMock);
    const config = loadTestConfig({
      RELAY_DRY_RUN: "false",
      RELAY_GROK_DISPATCH_LIVE: "true",
      RELAY_FEISHU_EGRESS_LIVE: "false",
      RELAY_ENABLE_ACCEPTANCE_FIXTURE: "true",
      PILOT_GROK_WEBHOOK_URL: "https://example.test/grok",
      PILOT_GROK_WEBHOOK_BEARER: "whsec",
    });
    const store = new MemoryRelayStore();
    ({ server } = createRelayHttpServer(config, store));
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        port = typeof addr === "object" && addr ? addr.port : 8780;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllGlobals();
  });

  it("dispatches with scoped ids and egress flags in JSON", async () => {
    const body = JSON.stringify({
      message_id: "acceptance_test_1",
      chat_id: "oc_acceptance_1",
      sender_open_id: "ou_acceptance_1",
      text: "pilot receipt test",
    });
    const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/acceptance/pilot-inbound",
          method: "POST",
          headers: {
            Authorization: `Bearer ${BEARER}`,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") })
          );
        }
      );
      req.on("error", reject);
      req.write(body);
      req.end();
    });
    const json = JSON.parse(text) as Record<string, unknown>;
    expect(status).toBe(200);
    expect(json.grok_dispatch_live).toBe(true);
    expect(json.feishu_egress_live).toBe(false);
    expect(json.action).toBe("dispatched");
    expect(String(json.relayCapability ?? json.relay_capability)).toMatch(/^rcap_/);
    expect(fetchMock).toHaveBeenCalled();
  });
});