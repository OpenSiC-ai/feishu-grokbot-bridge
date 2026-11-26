import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const BEARER = "test-mcp-bearer-secret-32chars";

describe("D1 capability TTL in worker runtime", () => {
  it("expires capability for MCP after TTL", async () => {
    const ingress = await SELF.fetch("http://relay-vitest.example/pilot/synthetic-ingress", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${BEARER}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message_id: "pilot_syn_ttl1",
        chat_id: "oc_pilot_syn_ttl",
        sender_open_id: "ou_pilot_syn_u",
        text: "ttl",
      }),
    });
    const inbound = (await ingress.json()) as { relay_capability: string; correlation_id: string };
    await new Promise((r) => setTimeout(r, 5));

    const receiptExpired = await SELF.fetch(
      `http://relay-vitest.example/pilot/receipt/status?correlation_id=${encodeURIComponent(inbound.correlation_id)}`,
      { headers: { Authorization: `Bearer ${BEARER}` } }
    );
    expect(receiptExpired.status).toBe(404);

    const transport = new StreamableHTTPClientTransport(new URL("http://relay-vitest.example/mcp"), {
      requestInit: { headers: { Authorization: `Bearer ${BEARER}` } },
      fetch: (input, init) => SELF.fetch(typeof input === "string" ? input : input.toString(), init),
    });
    const client = new Client({ name: "ttl-test", version: "0.2.0" });
    await client.connect(transport);
    const call = await client.callTool({
      name: "feishu_send_reply",
      arguments: { relay_capability: inbound.relay_capability, text: "late" },
    });
    expect(call.isError).toBe(true);
    await client.close();
  });
});