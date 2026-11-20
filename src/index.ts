import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig } from "./config.js";
import { createRelayHttpServer } from "./http/relay-server.js";
import { SqliteRelayStore } from "./store/sqlite-store.js";
import { safeJsonForLog } from "./lib/redact.js";
import { feishuEgressLive, grokDispatchLive } from "./lib/egress.js";

async function main(): Promise<void> {
  const config = loadConfig();
  mkdirSync(dirname(config.sqlitePath), { recursive: true });
  const store = new SqliteRelayStore(config.sqlitePath);
  const { server } = createRelayHttpServer(config, store);

  server.listen(config.httpPort, () => {
    console.log(
      safeJsonForLog({
        msg: "feishu-grokbot-bridge listening",
        port: config.httpPort,
        masterDryRun: config.masterDryRun,
        grokDispatchLive: grokDispatchLive(config),
        feishuEgressLive: feishuEgressLive(config),
        sqlite: config.sqlitePath,
        bindings: config.bindings.map((b) => b.bindingId),
      })
    );
  });
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : "startup_failed");
  process.exit(1);
});