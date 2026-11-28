/**
 * Print one UPDATE that sets mcp_http_bearer on an existing binding_settings row.
 * The bearer comes from the environment, never from argv.
 * Stdout is the SQL statement. It contains that secret. Do not commit it or copy it into logs.
 * This script does not write to D1 and does not deploy.
 *
 *   node --experimental-strip-types scripts/print-binding-mcp-bearer-sql.ts \
 *     --binding-id pilot-wu-sichun
 *
 * Required environment (name only here): BINDING_MCP_HTTP_BEARER.
 * Do not set it to the shared RELAY_MCP_HTTP_BEARER. That token stays pilot-jiang-sicheng only.
 */
import { renderMcpBearerUpdateSql } from "../src/store/binding-plain-sql.ts";

const FORBIDDEN_FLAGS = new Set([
  "--mcp-http-bearer",
  "--mcp-bearer",
  "--bearer",
  "--token",
  "--secret",
  "--app-secret",
  "--encrypt-key",
  "--verification-token",
  "--webhook-url",
  "--webhook-bearer",
]);

function fail(code: string): never {
  console.error(code);
  process.exit(1);
}

function parseFlags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i] ?? "";
    if (FORBIDDEN_FLAGS.has(flag)) fail("secret_on_argv");
    if (!flag.startsWith("--")) fail("args_invalid");
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) fail("args_invalid");
    const name = flag.slice(2);
    if (name in out) fail("args_invalid");
    out[name] = value;
  }
  return out;
}

const flags = parseFlags(process.argv.slice(2));
const allowed = new Set(["binding-id", "now-ms"]);
for (const key of Object.keys(flags)) {
  if (!allowed.has(key)) fail("args_invalid");
}

const nowFlag = flags["now-ms"];
const nowMs = nowFlag === undefined ? Date.now() : Number(nowFlag);
if (!Number.isSafeInteger(nowMs) || nowMs < 0) fail("args_invalid");

const bearer = process.env.BINDING_MCP_HTTP_BEARER;
if (!bearer) fail("missing_env:BINDING_MCP_HTTP_BEARER");

let sql: string;
try {
  sql = renderMcpBearerUpdateSql(flags["binding-id"] ?? "", bearer, nowMs);
} catch (error) {
  const code = error instanceof Error ? error.message : "";
  if (code === "identity_invalid" || code === "secret_invalid" || code === "now_invalid") fail(code);
  fail("secret_invalid");
}

process.stdout.write(
  [
    "-- Per-binding MCP bearer. Run this single UPDATE via the D1 query API at cutover.",
    "-- Do not commit this output. Do not apply it to production until that cutover.",
    "-- Do not use the shared RELAY_MCP_HTTP_BEARER value here.",
    sql,
    "",
  ].join("\n")
);
