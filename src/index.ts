import { loadConfig } from "./config.js";
import { createFeishuRequestHandler } from "./http/server.js";
import { createRelayMcpServer } from "./mcp/server.js";
import { mountMcpHttp } from "./mcp/http-transport.js";
import { RelayOrchestrator } from "./relay/orchestrator.js";
import { MemoryRelayStore } from "./store/memory-store.js";
import http from "node:http";

async function main(): Promise<void> {
  const config = loadConfig();
  const store = new MemoryRelayStore();
  const orchestrator = new RelayOrchestrator({ config, store });
  const mcp = createRelayMcpServer(orchestrator);

  const feishuHandler = createFeishuRequestHandler(config, orchestrator);
  const mcpListener = mountMcpHttp(mcp, {
    bearer: config.mcpHttpBearer,
    path: "/mcp",
  });

  const root = http.createServer(async (req, res) => {
    const url = req.url?.split("?")[0];
    if (url === "/mcp" && (config.mcpMode === "http" || config.mcpMode === "both")) {
      await mcpListener(req, res);
      if (!res.writableEnded) res.writeHead(404).end();
      return;
    }
    await feishuHandler(req, res);
  });

  if (config.mcpMode === "stdio") {
    console.error("RELAY_MCP_MODE=stdio: use npm run relay:mcp-stdio for MCP; HTTP still serves Feishu.");
  }

  root.listen(config.httpPort, () => {
    console.log(
      JSON.stringify({
        msg: "feishu-grokbot-bridge listening",
        port: config.httpPort,
        dryRun: config.relayDryRun,
        bindings: config.bindings.map((b) => ({
          bindingId: b.bindingId,
          feishuAppId: b.feishuAppId,
          grokBotId: b.grokBotId,
        })),
      })
    );
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});