import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { RelayOrchestrator } from "../relay/orchestrator.js";

const TOOL_NAME = "feishu_send_reply";

export function createRelayMcpServer(orchestrator: RelayOrchestrator): Server {
  const server = new Server(
    {
      name: "feishu-grokbot-bridge",
      version: "0.1.0",
    },
    {
      capabilities: { tools: {} },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: TOOL_NAME,
        description:
          "Send a text reply to the Feishu chat that triggered the current relay webhook. " +
          "Requires the server-issued relay_capability from the webhook body. " +
          "Does not accept grok_bot_id or feishu chat identifiers from the caller for authorization.",
        inputSchema: {
          type: "object",
          properties: {
            relay_capability: {
              type: "string",
              description: "Opaque capability token from the inbound Feishu webhook dispatch payload.",
            },
            text: { type: "string", description: "Plain-text reply body." },
            idempotency_key: {
              type: "string",
              description:
                "Ignored for send authorization. At most one successful reply per relay_capability.",
            },
          },
          required: ["relay_capability", "text"],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== TOOL_NAME) {
      return {
        content: [{ type: "text", text: "unknown_tool" }],
        isError: true,
      };
    }

    const args = request.params.arguments ?? {};
    const capability = typeof args.relay_capability === "string" ? args.relay_capability : "";
    const text = typeof args.text === "string" ? args.text : "";
    const idempotencyKey =
      typeof args.idempotency_key === "string" ? args.idempotency_key : undefined;

    if (!capability || !text.trim()) {
      return {
        content: [{ type: "text", text: "missing_relay_capability_or_text" }],
        isError: true,
      };
    }

    const result = await orchestrator.completeFeishuReply({
      capabilityToken: capability,
      text: text.trim(),
      idempotencyKey,
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(result),
        },
      ],
      isError: !result.ok,
    };
  });

  return server;
}