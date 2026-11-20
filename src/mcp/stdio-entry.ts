import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "../config.js";
import { createRelayMcpServer } from "./server.js";
import { MemoryRelayStore } from "../store/memory-store.js";
import { RelayOrchestrator } from "../relay/orchestrator.js";

async function main(): Promise<void> {
  const config = loadConfig({ ...process.env, RELAY_DRY_RUN: process.env.RELAY_DRY_RUN ?? "true" });
  const store = new MemoryRelayStore();
  const orchestrator = new RelayOrchestrator({ config, store });
  const server = createRelayMcpServer(orchestrator);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});