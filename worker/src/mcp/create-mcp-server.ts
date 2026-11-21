import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import type { RelayOrchestrator } from "../relay/orchestrator";

const FEISHU_SEND_REPLY_INPUT = {
  type: "object" as const,
  properties: {
    relay_capability: {
      type: "string",
      description: "Opaque capability token from synthetic ingress or future Feishu dispatch payload.",
    },
    text: { type: "string", description: "Plain-text reply body." },
    idempotency_key: {
      type: "string",
      description: "Ignored for authorization; outbound dedup is keyed by capability.",
    },
  },
  required: ["relay_capability", "text"],
};

export function buildMcpServer(orchestrator: RelayOrchestrator): McpServer {
  const server = new McpServer({
    name: "feishu-grokbot-bridge",
    version: "0.2.0-pilot",
  });

  server.registerTool(
    "feishu_send_reply",
    {
      description:
        "Send a text reply to the Feishu chat that triggered the webhook. " +
        "Requires server-issued relay_capability (not caller/Bot identity proof).",
      inputSchema: fromJsonSchema<{ relay_capability: string; text: string; idempotency_key?: string }>(
        FEISHU_SEND_REPLY_INPUT
      ),
    },
    async ({ relay_capability, text }) => {
      const result = await orchestrator.completeFeishuReply({
        capabilityToken: relay_capability,
        text: text.trim(),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        isError: !result.ok,
      };
    }
  );

  return server;
}