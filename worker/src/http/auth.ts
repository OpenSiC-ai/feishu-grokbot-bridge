import type { RelayConfig } from "../config";
import { PILOT_DIRECT_BINDING_ID } from "../relay/direct-target";

export type McpCaller = { bindingId: string };

export function authorizeBearer(request: Request, expected: string): boolean {
  const auth = request.headers.get("authorization") ?? "";
  return auth === `Bearer ${expected}`;
}

/**
 * The bearer is the only caller identity. The URL and the tool arguments are not read.
 * RELAY_MCP_HTTP_BEARER is pilot-jiang-sicheng even when that binding is not loaded,
 * and even when some other binding stored the same string.
 * Any other accepted bearer matches exactly one binding's mcpHttpBearer.
 */
export function resolveMcpCaller(request: Request, config: RelayConfig): McpCaller | undefined {
  if (config.mcpHttpBearer && authorizeBearer(request, config.mcpHttpBearer)) {
    return { bindingId: PILOT_DIRECT_BINDING_ID };
  }
  const auth = request.headers.get("authorization") ?? "";
  const prefix = "Bearer ";
  if (!auth.startsWith(prefix)) return undefined;
  const token = auth.slice(prefix.length);
  let matched: string | undefined;
  let count = 0;
  for (const binding of config.bindings) {
    const expected = binding.mcpHttpBearer;
    if (!expected || expected === config.mcpHttpBearer) continue;
    if (token === expected) {
      count += 1;
      matched = binding.bindingId;
    }
  }
  if (count !== 1 || !matched) return undefined;
  return { bindingId: matched };
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}