import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

/**
 * Minimal streamable HTTP MCP listener.
 * Bearer token is transport-level only; see SECURITY.md for caller-identity limits.
 */
export function mountMcpHttp(
  mcpServer: Server,
  opts: { bearer?: string; path?: string }
): http.RequestListener {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  const path = opts.path ?? "/mcp";
  let connected = false;

  const ensureConnected = async () => {
    if (!connected) {
      await mcpServer.connect(transport);
      connected = true;
    }
  };

  return async (req, res) => {
    if (req.url?.split("?")[0] !== path) return;

    if (opts.bearer) {
      const auth = req.headers.authorization ?? "";
      if (auth !== `Bearer ${opts.bearer}`) {
        res.writeHead(401).end();
        return;
      }
    }

    await ensureConnected();
    await transport.handleRequest(req, res);
  };
}