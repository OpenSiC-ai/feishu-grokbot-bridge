import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRelayHttpServer } from "../src/http/relay-server.js";
import { MemoryRelayStore } from "../src/store/memory-store.js";
import { loadTestConfig } from "./helpers.js";

describe("HTTP auth edges", () => {
  let port: number;
  let server: http.Server;

  beforeAll(async () => {
    const config = loadTestConfig({ RELAY_ENABLE_ACCEPTANCE_FIXTURE: "true" });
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
  });

  it("acceptance fixture returns 401 without bearer", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/acceptance/pilot-inbound`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message_id: "acceptance_x", text: "hi" }),
    });
    expect(res.status).toBe(401);
  });

  it("MCP returns 401 without bearer", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });
});