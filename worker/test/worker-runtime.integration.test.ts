import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { env, fetchMock, SELF } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const BEARER = "test-mcp-bearer-secret-32chars";
const MCP_ORIGIN = "http://relay-vitest.example/mcp";

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return { Authorization: `Bearer ${BEARER}`, ...(extra ?? {}) };
}

async function mcpClient(): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(MCP_ORIGIN), {
    requestInit: { headers: authHeaders() },
    fetch: (input, init) => SELF.fetch(typeof input === "string" ? input : input.toString(), init),
  });
  const client = new Client({ name: "vitest-worker-runtime", version: "0.2.0" });
  await client.connect(transport);
  return client;
}

describe("worker runtime integration", () => {
  beforeAll(() => {
    fetchMock.activate();
    fetchMock.disableNetConnect();
    fetchMock
      .get("https://grok-pilot.test")
      .intercept({ method: "POST", path: "/routine" })
      .reply(200, "ok");
  });

  afterEach(() => {
    fetchMock.assertNoPendingInterceptors();
  });

  it("POST /feishu/*/events fail-closes without ingress secrets", async () => {
    const res = await SELF.fetch("http://relay-vitest.example/feishu/pilot-jiang-sicheng/events", {
      method: "POST",
    });
    expect(res.status).toBe(503);
    const json = (await res.json()) as {
      error: string;
      feishu_crypto_ingress: { status: string; live_feishu_verified: boolean };
    };
    expect(json.error).toBe("feishu_ingress_fail_closed");
    expect(json.feishu_crypto_ingress.status).toBe("fail_closed");
    expect(json.feishu_crypto_ingress.live_feishu_verified).toBe(false);
  });

  it("rejects MCP without bearer and with bad bearer", async () => {
    const noAuth = await SELF.fetch(MCP_ORIGIN, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 1, params: {} }),
    });
    expect(noAuth.status).toBe(401);

    const bad = await SELF.fetch(MCP_ORIGIN, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 1, params: {} }),
    });
    expect(bad.status).toBe(401);
  });

  it("rejects pilot ingress with forbidden URL field", async () => {
    const res = await SELF.fetch("http://relay-vitest.example/pilot/synthetic-ingress", {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({
        message_id: "pilot_syn_url1",
        chat_id: "oc_pilot_syn_c",
        sender_open_id: "ou_pilot_syn_u",
        text: "https://evil.example/ssrf",
      }),
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: string };
    expect(json.error).toBe("url_field_forbidden");
  });

  it("synthetic ingress -> Grok fetch stub -> MCP initialize/list/call with D1", async () => {
    const ingress = await SELF.fetch("http://relay-vitest.example/pilot/synthetic-ingress", {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({
        message_id: "pilot_syn_mcp1",
        chat_id: "oc_pilot_syn_mcp",
        sender_open_id: "ou_pilot_syn_u",
        text: "worker runtime mcp",
      }),
    });
    expect(ingress.status).toBe(200);
    const inbound = (await ingress.json()) as {
      action: string;
      correlation_id: string;
      relay_capability: string;
      grok_dispatch_live: boolean;
      feishu_egress_live: boolean;
    };
    expect(inbound.action).toBe("dispatched");
    expect(inbound.grok_dispatch_live).toBe(true);
    expect(inbound.feishu_egress_live).toBe(false);
    expect(inbound.correlation_id).toBeTruthy();
    expect(inbound.relay_capability).toMatch(/^rcap_/);

    const receipt = await SELF.fetch(
      `http://relay-vitest.example/pilot/receipt/status?correlation_id=${encodeURIComponent(inbound.correlation_id)}`,
      { headers: authHeaders() }
    );
    expect(receipt.status).toBe(200);
    const receiptJson = (await receipt.json()) as {
      correlation_id: string;
      reply_completed: boolean;
    };
    expect(receiptJson.correlation_id).toBe(inbound.correlation_id);
    expect(receiptJson.reply_completed).toBe(false);
    const receiptText = await receipt.clone().text();
    expect(receiptText).not.toContain(inbound.relay_capability);
    expect(receiptText).not.toContain(BEARER);

    const capRejected = await SELF.fetch(
      `http://relay-vitest.example/pilot/receipt/status?capability=${encodeURIComponent(inbound.relay_capability)}`,
      { headers: authHeaders() }
    );
    expect(capRejected.status).toBe(400);

    const client = await mcpClient();
    const tools = await client.listTools();
    expect(tools.tools.some((t) => t.name === "feishu_send_reply")).toBe(true);

    const call = await client.callTool({
      name: "feishu_send_reply",
      arguments: { relay_capability: inbound.relay_capability, text: "mcp-reply" },
    });
    expect(call.isError).not.toBe(true);
    const textBlock = call.content?.find((c) => c.type === "text");
    expect(textBlock?.type).toBe("text");
    if (textBlock?.type === "text") {
      const parsed = JSON.parse(textBlock.text) as {
        ok: boolean;
        suppressed?: string;
        dryRun?: boolean;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.suppressed).toBe("feishu_egress_disabled");
    }

    const receiptAfter = await SELF.fetch(
      `http://relay-vitest.example/pilot/receipt/status?correlation_id=${encodeURIComponent(inbound.correlation_id)}`,
      { headers: authHeaders() }
    );
    const afterJson = (await receiptAfter.json()) as { reply_completed: boolean; outbound_status: string };
    expect(afterJson.reply_completed).toBe(true);
    expect(afterJson.outbound_status).toBe("dry_run");

    await client.close();
  });

  it("duplicate concurrent MCP tool calls allow one success", async () => {
    const ingress = await SELF.fetch("http://relay-vitest.example/pilot/synthetic-ingress", {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({
        message_id: "pilot_syn_dup1",
        chat_id: "oc_pilot_syn_dup",
        sender_open_id: "ou_pilot_syn_u",
        text: "dup",
      }),
    });
    const inbound = (await ingress.json()) as { relay_capability: string };
    const client = await mcpClient();
    const [a, b] = await Promise.all([
      client.callTool({
        name: "feishu_send_reply",
        arguments: { relay_capability: inbound.relay_capability, text: "one" },
      }),
      client.callTool({
        name: "feishu_send_reply",
        arguments: { relay_capability: inbound.relay_capability, text: "two" },
      }),
    ]);
    const outcomes = [a, b].map((call) => {
      const block = call.content?.find((c) => c.type === "text");
      return block?.type === "text" ? JSON.parse(block.text) : {};
    }) as Array<{ ok?: boolean; duplicate?: boolean }>;
    const successes = outcomes.filter((o) => o.ok && !o.duplicate);
    const dupOrInflight = outcomes.filter((o) => !o.ok || o.duplicate);
    expect(successes.length).toBe(1);
    expect(dupOrInflight.length).toBe(1);
    await client.close();
  });

  it("rejects tampered binding context in D1 (tenant_mismatch)", async () => {
    const ingress = await SELF.fetch("http://relay-vitest.example/pilot/synthetic-ingress", {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({
        message_id: "pilot_syn_tamper1",
        chat_id: "oc_pilot_syn_tamper",
        sender_open_id: "ou_pilot_syn_u",
        text: "tamper",
      }),
    });
    const inbound = (await ingress.json()) as { relay_capability: string };
    await env.RELAY_DB.prepare(`UPDATE capabilities SET feishu_app_id = ? WHERE capability_token = ?`)
      .bind("other-app-id", inbound.relay_capability)
      .run();

    const client = await mcpClient();
    const call = await client.callTool({
      name: "feishu_send_reply",
      arguments: { relay_capability: inbound.relay_capability, text: "nope" },
    });
    expect(call.isError).toBe(true);
    const block = call.content?.find((c) => c.type === "text");
    if (block?.type === "text") {
      const parsed = JSON.parse(block.text) as { error?: string };
      expect(parsed.error).toBe("tenant_mismatch");
    }
    await client.close();
  });
});