import { randomUUID } from "node:crypto";
import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function readSessionId(req: http.IncomingMessage): string | undefined {
  const raw = req.headers["mcp-session-id"];
  return typeof raw === "string" ? raw : undefined;
}

/**
 * Streamable HTTP MCP with session map (SDK stateful pattern).
 * Bearer required at edge; does not identify which Grok Bot is calling.
 */
export function mountMcpHttp(
  mcpServer: Server,
  opts: { bearer: string; path?: string }
): http.RequestListener {
  const path = opts.path ?? "/mcp";
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  return async (req, res) => {
    if (req.url?.split("?")[0] !== path) return;

    const auth = req.headers.authorization ?? "";
    if (auth !== `Bearer ${opts.bearer}`) {
      res.writeHead(401).end();
      return;
    }

    const body = await readBody(req);
    const sessionId = readSessionId(req);
    const existing = sessionId ? sessions.get(sessionId) : undefined;

    if (existing) {
      await existing.handleRequest(req, res, body);
      return;
    }

    if (sessionId) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "session_not_found" }));
      return;
    }

    if (!isInitializeRequest(body)) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "initialize_required" }));
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        sessions.set(sid, transport);
      },
    });
    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid) sessions.delete(sid);
    };

    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, body);
  };
}