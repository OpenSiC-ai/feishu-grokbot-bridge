import http from "node:http";
import * as lark from "@larksuiteoapi/node-sdk";
import type { RelayConfig } from "../config.js";
import { parseImMessageReceiveV1 } from "../feishu/message-parse.js";
import type { RelayOrchestrator } from "../relay/orchestrator.js";

function extractAppIdFromEventHeader(headers: http.IncomingHttpHeaders): string | undefined {
  const app = headers["x-lark-app-id"] ?? headers["x-lark-appid"];
  return typeof app === "string" ? app : undefined;
}

export function createFeishuRequestHandler(
  config: RelayConfig,
  orchestrator: RelayOrchestrator
): http.RequestListener {
  const dispatchers = new Map<string, lark.EventDispatcher>();

  for (const binding of config.bindings) {
    const dispatcher = new lark.EventDispatcher({
      encryptKey: binding.feishuEncryptKey ?? "",
      verificationToken: binding.feishuVerificationToken ?? "",
    }).register({
      "im.message.receive_v1": async (data) => {
        const parsed = parseImMessageReceiveV1(data, binding.feishuBotOpenId);
        if (!parsed) return;
        await orchestrator.handleFeishuMessage(binding.feishuAppId, parsed);
      },
    });
    dispatchers.set(binding.feishuAppId, dispatcher);
  }

  const handlerForApp = (appId: string) => {
    const binding = config.bindings.find((b) => b.feishuAppId === appId);
    const dispatcher = dispatchers.get(appId);
    if (!binding || !dispatcher) return null;
    return lark.adaptDefault(`/feishu/${binding.bindingId}/events`, dispatcher, {
      autoChallenge: true,
    });
  };

  return async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            masterDryRun: config.masterDryRun,
            grokDispatchLive: config.masterDryRun ? false : config.grokDispatchLive,
            feishuEgressLive: config.masterDryRun ? false : config.feishuEgressLive,
          })
        );
        return;
      }

      const appId =
        extractAppIdFromEventHeader(req.headers) ??
        (() => {
          const m = req.url?.match(/^\/feishu\/([^/]+)\/events/);
          if (!m) return undefined;
          const binding = config.bindings.find((b) => b.bindingId === m[1]);
          return binding?.feishuAppId;
        })();

      if (!appId) {
        res.writeHead(404).end();
        return;
      }

      const adapt = handlerForApp(appId);
      if (!adapt) {
        res.writeHead(404).end();
        return;
      }

      await adapt(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    }
  };
}

export function createHttpServer(
  config: RelayConfig,
  orchestrator: RelayOrchestrator
): http.Server {
  return http.createServer(createFeishuRequestHandler(config, orchestrator));
}