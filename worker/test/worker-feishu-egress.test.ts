import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const BEARER = "test-mcp-bearer-secret-32chars";

describe("Feishu egress flag on but Workers denies live send", () => {
  it("returns feishu_live_egress_not_supported_on_workers_pilot", async () => {
    const health = await SELF.fetch("http://relay-vitest.example/healthz");
    const h = (await health.json()) as { feishu_egress_live: boolean; masterDryRun: boolean };
    expect(h.masterDryRun).toBe(false);
    expect(h.feishu_egress_live).toBe(true);

    const ingress = await SELF.fetch("http://relay-vitest.example/pilot/synthetic-ingress", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${BEARER}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message_id: "pilot_syn_feishu_on",
        chat_id: "oc_pilot_syn_feishu_on",
        sender_open_id: "ou_pilot_syn_u",
        text: "feishu-on",
      }),
    });
    const inbound = (await ingress.json()) as { relay_capability: string };
    const transport = new StreamableHTTPClientTransport(new URL("http://relay-vitest.example/mcp"), {
      requestInit: { headers: { Authorization: `Bearer ${BEARER}` } },
      fetch: (input, init) => SELF.fetch(typeof input === "string" ? input : input.toString(), init),
    });
    const client = new Client({ name: "feishu-egress", version: "0.2.0" });
    await client.connect(transport);
    const call = await client.callTool({
      name: "feishu_send_reply",
      arguments: { relay_capability: inbound.relay_capability, text: "live?" },
    });
    expect(call.isError).toBe(true);
    const block = call.content?.find((c) => c.type === "text");
    if (block?.type === "text") {
      const parsed = JSON.parse(block.text) as { error?: string };
      expect(parsed.error).toBe("feishu_live_egress_not_supported_on_workers_pilot");
    }
    await client.close();
  });
});