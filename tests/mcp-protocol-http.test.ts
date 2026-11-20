import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRelayHttpServer } from "../src/http/relay-server.js";
import type { RelayOrchestrator } from "../src/relay/orchestrator.js";
import { MemoryRelayStore } from "../src/store/memory-store.js";
import { loadTestConfig } from "./helpers.js";

const BEARER = "test-mcp-bearer-secret-32chars";

describe("MCP streamable HTTP", () => {
  let port: number;
  let server: http.Server;
  let capability: string;
  let orchestrator: RelayOrchestrator;

  beforeAll(async () => {
    const config = loadTestConfig();
    const store = new MemoryRelayStore();
    const created = createRelayHttpServer(config, store);
    server = created.server;
    orchestrator = created.orchestrator;

    const dispatch = await orchestrator.handleFeishuMessage(config.bindings[0]!.feishuAppId, {
      messageId: "om_mcp",
      chatId: "oc_mcp",
      chatKind: "p2p",
      senderOpenId: "ou_mcp",
      text: "hello",
      mentionedBot: false,
    });
    capability = dispatch.relayCapability!;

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

  it("lists tools and calls feishu_send_reply", async () => {
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp`),
      { requestInit: { headers: { Authorization: `Bearer ${BEARER}` } } }
    );
    const client = new Client({ name: "vitest", version: "0.0.0" });
    await client.connect(transport);

    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("feishu_send_reply");

    const call = await client.callTool({
      name: "feishu_send_reply",
      arguments: {
        relay_capability: capability,
        text: "reply",
      },
    });
    const text = call.content?.[0];
    expect(text?.type).toBe("text");
    if (text?.type === "text") {
      const parsed = JSON.parse(text.text) as { ok?: boolean };
      expect(parsed.ok).toBe(true);
    }

    await transport.close();
  });
});