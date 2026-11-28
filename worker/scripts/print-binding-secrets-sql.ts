/**
 * Print one INSERT that stores a binding's connection secrets in plaintext columns.
 * Secret values come from the environment, never from argv.
 * Stdout is the SQL statement. It contains those secret values. Do not commit it or copy it into logs.
 * This script does not write to D1 and does not deploy.
 *
 *   node --experimental-strip-types scripts/print-binding-secrets-sql.ts \
 *     --binding-id example-second-binding \
 *     --grok-bot-id 22222222-2222-4222-8222-222222222222 \
 *     --feishu-app-id cli_exampleappid \
 *     --feishu-domain https://open.feishu.cn \
 *     --bot-open-id ou_examplebotopenid \
 *     --group-response mention
 *
 * Required environment (names only here): BINDING_APP_SECRET, BINDING_ENCRYPT_KEY,
 * BINDING_VERIFICATION_TOKEN, BINDING_GROK_WEBHOOK_URL, BINDING_GROK_WEBHOOK_BEARER.
 */
import { normalizePlainSecrets, renderPlainBindingSql, validatePlainIdentity } from "../src/store/binding-plain-sql.ts";

const FORBIDDEN_FLAGS = new Set([
  "--app-secret",
  "--encrypt-key",
  "--verification-token",
  "--webhook-url",
  "--webhook-bearer",
  "--master-key",
  "--secret",
  "--token",
]);

const ENV_FIELDS = [
  ["BINDING_APP_SECRET", "appSecret"],
  ["BINDING_ENCRYPT_KEY", "encryptKey"],
  ["BINDING_VERIFICATION_TOKEN", "verificationToken"],
  ["BINDING_GROK_WEBHOOK_URL", "grokWebhookUrl"],
  ["BINDING_GROK_WEBHOOK_BEARER", "grokWebhookBearer"],
] as const;

function fail(code: string): never {
  console.error(code);
  process.exit(1);
}

function parseFlags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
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
const allowed = new Set(["binding-id", "grok-bot-id", "feishu-app-id", "feishu-domain", "bot-open-id", "group-response", "now-ms"]);
for (const key of Object.keys(flags)) {
  if (!allowed.has(key)) fail("args_invalid");
}
const identity = validatePlainIdentity({
  bindingId: flags["binding-id"] ?? "",
  grokBotId: flags["grok-bot-id"],
  feishuAppId: flags["feishu-app-id"] ?? "",
  feishuDomain: flags["feishu-domain"] ?? "",
  botOpenId: flags["bot-open-id"] ?? "",
  groupResponse: flags["group-response"],
});
if (!identity.ok) fail(identity.error);

const nowFlag = flags["now-ms"];
const nowMs = nowFlag === undefined ? Date.now() : Number(nowFlag);
if (!Number.isSafeInteger(nowMs) || nowMs < 0) fail("args_invalid");

const secrets: Record<string, string> = {};
for (const [envName, field] of ENV_FIELDS) {
  const value = process.env[envName];
  if (!value) fail(`missing_env:${envName}`);
  secrets[field] = value;
}
const plain = normalizePlainSecrets(secrets);
if (!plain.ok) fail(plain.error);

let sql: string;
try {
  sql = renderPlainBindingSql(identity.identity, plain.secrets, nowMs);
} catch {
  fail("secret_invalid");
}

process.stdout.write(
  [
    "-- Plaintext connection secrets. Run this single INSERT via the D1 query API at cutover.",
    "-- Do not commit this output. Do not apply it to production until that cutover.",
    sql,
    "",
  ].join("\n")
);
