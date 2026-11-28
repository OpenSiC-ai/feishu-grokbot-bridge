import type { RelayConfig } from "../config";
import { PILOT_DIRECT_BINDING_ID } from "../relay/direct-target";
import { MIN_MCP_BEARER_LENGTH, normalizeMcpBearer } from "../store/binding-plain-sql";

export type McpCaller = { bindingId: string };

export const INVALID_MCP_BEARER = "invalid_mcp_bearer";

export function authorizeBearer(request: Request, expected: string): boolean {
  const auth = request.headers.get("authorization") ?? "";
  return auth === `Bearer ${expected}`;
}

/**
 * Exact bearer match. RELAY_MCP_HTTP_BEARER is pilot-jiang-sicheng even when
 * that binding is not loaded. A row value that is empty, shorter than 16
 * characters, or equal to the shared bearer is ignored. More than one row
 * match is not a caller.
 */
export function matchMcpBearer(token: string, config: RelayConfig): McpCaller | undefined {
  if (config.mcpHttpBearer && token === config.mcpHttpBearer) {
    return { bindingId: PILOT_DIRECT_BINDING_ID };
  }
  let matched: string | undefined;
  let count = 0;
  for (const binding of config.bindings) {
    const expected = binding.mcpHttpBearer;
    if (!expected || expected === config.mcpHttpBearer) continue;
    if (expected.length < MIN_MCP_BEARER_LENGTH) continue;
    if (token === expected) {
      count += 1;
      matched = binding.bindingId;
    }
  }
  if (count !== 1 || !matched) return undefined;
  return { bindingId: matched };
}

/**
 * The header bearer is the only identity that opens /mcp.
 * The URL and the tool arguments are not read here.
 */
export function resolveMcpCaller(request: Request, config: RelayConfig): McpCaller | undefined {
  const auth = request.headers.get("authorization") ?? "";
  const prefix = "Bearer ";
  if (!auth.startsWith(prefix)) return undefined;
  return matchMcpBearer(auth.slice(prefix.length), config);
}

/**
 * feishu_send_direct identity.
 * An omitted body bearer keeps the header caller.
 * A present body bearer selects the binding and never falls back to the header.
 * The error does not include the bearer.
 */
export function resolveDirectSendCaller(args: {
  headerBindingId: string;
  bodyBearer: unknown;
  config: RelayConfig;
}): { ok: true; bindingId: string } | { ok: false; error: typeof INVALID_MCP_BEARER } {
  if (args.bodyBearer === undefined) return { ok: true, bindingId: args.headerBindingId };
  const token = normalizeMcpBearer(args.bodyBearer);
  if (!token) return { ok: false, error: INVALID_MCP_BEARER };
  const caller = matchMcpBearer(token, args.config);
  if (!caller) return { ok: false, error: INVALID_MCP_BEARER };
  return { ok: true, bindingId: caller.bindingId };
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}
