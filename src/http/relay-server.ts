import http from "node:http";
import type { RelayConfig } from "../config.js";
import { feishuEgressLive, grokDispatchLive } from "../lib/egress.js";
import { safeJsonForLog } from "../lib/redact.js";
import { createRelayMcpServer } from "../mcp/server.js";
import { mountMcpHttp } from "../mcp/http-transport.js";
import { RelayOrchestrator } from "../relay/orchestrator.js";
import type { RelayStore } from "../store/relay-store.js";
import { createFeishuRequestHandler } from "./server.js";

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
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

function bearerAuthorized(req: http.IncomingMessage, bearer: string): boolean {
  const auth = req.headers.authorization ?? "";
  return auth === `Bearer ${bearer}`;
}

function isAcceptanceScoped(body: {
  message_id?: string;
  chat_id?: string;
  sender_open_id?: string;
}): boolean {
  const mid = body.message_id ?? "";
  const chat = body.chat_id ?? "oc_acceptance_default";
  const sender = body.sender_open_id ?? "ou_acceptance_default";
  return (
    mid.startsWith("acceptance_") &&
    chat.startsWith("oc_acceptance_") &&
    sender.startsWith("ou_acceptance_")
  );
}

export function createRelayHttpServer(
  config: RelayConfig,
  store: RelayStore
): { server: http.Server; orchestrator: RelayOrchestrator } {
  const orchestrator = new RelayOrchestrator({ config, store });
  const mcp = createRelayMcpServer(orchestrator);
  const mcpListener = mountMcpHttp(mcp, { bearer: config.mcpHttpBearer, path: "/mcp" });
  const feishuHandler = createFeishuRequestHandler(config, orchestrator);
  const pilot = config.bindings[0];

  const server = http.createServer(async (req, res) => {
    const url = req.url?.split("?")[0];

    if (url === "/mcp") {
      await mcpListener(req, res);
      if (!res.writableEnded) res.writeHead(404).end();
      return;
    }

    if (
      url === "/acceptance/pilot-inbound" &&
      config.enableAcceptanceFixture &&
      req.method === "POST"
    ) {
      try {
        if (!bearerAuthorized(req, config.mcpHttpBearer)) {
          res.writeHead(401).end();
          return;
        }
        const body = (await readJsonBody(req)) as {
          message_id?: string;
          text?: string;
          chat_id?: string;
          sender_open_id?: string;
        };
        if (!body.text?.trim() || !body.message_id || !isAcceptanceScoped(body)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "acceptance_scope_violation" }));
          return;
        }

        const result = await orchestrator.handleFeishuMessage(pilot.feishuAppId, {
          messageId: body.message_id,
          chatId: body.chat_id ?? "oc_acceptance_default",
          chatKind: "p2p",
          senderOpenId: body.sender_open_id ?? "ou_acceptance_default",
          text: body.text.trim(),
          mentionedBot: false,
        });

        const payload = {
          ...result,
          grok_dispatch_live: grokDispatchLive(config),
          feishu_egress_live: feishuEgressLive(config),
          binding_id: pilot.bindingId,
        };
        console.log(safeJsonForLog({ msg: "acceptance_fixture", ...payload }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      } catch {
        if (!res.headersSent) res.writeHead(500).end();
      }
      return;
    }

    await feishuHandler(req, res);
  });

  return { server, orchestrator };
}