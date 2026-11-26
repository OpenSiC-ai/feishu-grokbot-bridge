import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PILOT_MESSAGE_PREFIX } from "../src/pilot/scope";
import type { Unstable_DevWorker } from "wrangler";

export function workerOrigin(worker: Unstable_DevWorker): string {
  return `http://${worker.address}:${worker.port}`;
}

/** Fresh pilot-scoped message id (D1 dedup persists across vitest runs). */
export function uniquePilotMessageId(label: string): string {
  return `${PILOT_MESSAGE_PREFIX}${label}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export async function connectMcpClient(
  worker: Unstable_DevWorker,
  bearer: string,
  name = "vitest-worker-runtime"
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${workerOrigin(worker)}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
  });
  const client = new Client({ name, version: "0.2.0" });
  await client.connect(transport);
  return client;
}