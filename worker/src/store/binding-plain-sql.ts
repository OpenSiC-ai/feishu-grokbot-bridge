/**
 * Plaintext connection secrets for one binding_settings row.
 * Values are written to D1 columns. They are not Worker secrets and not ciphertext.
 */

const BINDING_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;
const BOT_OPEN_ID_RE = /^ou_[A-Za-z0-9]{4,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OFFICIAL_DOMAINS = new Set(["https://open.feishu.cn", "https://open.larksuite.com"]);
const MAX_SECRET_CHARS = 4096;
export const MIN_MCP_BEARER_LENGTH = 16;

export const PLAIN_SECRET_COLUMNS = [
  "app_secret",
  "encrypt_key",
  "verification_token",
  "grok_webhook_url",
  "grok_webhook_bearer",
] as const;

export type PlainSecretFields = {
  appSecret?: string;
  encryptKey?: string;
  verificationToken?: string;
  grokWebhookUrl?: string;
  grokWebhookBearer?: string;
};

export type PlainIdentity = {
  bindingId: string;
  grokBotId?: string;
  feishuAppId: string;
  feishuDomain: string;
  botOpenId: string;
  groupResponse: "mention" | "all";
};

const FIELD_SPECS = [
  ["appSecret", "text"],
  ["encryptKey", "text"],
  ["verificationToken", "text"],
  ["grokWebhookUrl", "url"],
  ["grokWebhookBearer", "text"],
] as const;

export function validatePlainIdentity(input: {
  bindingId: string;
  grokBotId?: string;
  feishuAppId: string;
  feishuDomain: string;
  botOpenId: string;
  groupResponse?: string;
}): { ok: true; identity: PlainIdentity } | { ok: false; error: "identity_invalid" } {
  const groupResponse = input.groupResponse ?? "mention";
  if (groupResponse !== "mention" && groupResponse !== "all") return { ok: false, error: "identity_invalid" };
  if (!BINDING_ID_RE.test(input.bindingId)) return { ok: false, error: "identity_invalid" };
  if (!APP_ID_RE.test(input.feishuAppId)) return { ok: false, error: "identity_invalid" };
  if (!OFFICIAL_DOMAINS.has(input.feishuDomain)) return { ok: false, error: "identity_invalid" };
  if (!BOT_OPEN_ID_RE.test(input.botOpenId)) return { ok: false, error: "identity_invalid" };
  if (input.grokBotId !== undefined && !UUID_RE.test(input.grokBotId)) return { ok: false, error: "identity_invalid" };
  return {
    ok: true,
    identity: {
      bindingId: input.bindingId,
      grokBotId: input.grokBotId,
      feishuAppId: input.feishuAppId,
      feishuDomain: input.feishuDomain,
      botOpenId: input.botOpenId,
      groupResponse,
    },
  };
}

/** Reject a provided field that is empty or not a usable secret. At least one field is required. */
export function normalizePlainSecrets(
  input: PlainSecretFields
): { ok: true; secrets: PlainSecretFields } | { ok: false; error: "secret_invalid" } {
  const secrets: PlainSecretFields = {};
  let seen = false;
  for (const [field, kind] of FIELD_SPECS) {
    const raw = input[field];
    if (raw === undefined) continue;
    seen = true;
    const cleaned = kind === "url" ? cleanWebhookUrl(raw) : cleanSecret(raw);
    if (!cleaned) return { ok: false, error: "secret_invalid" };
    secrets[field] = cleaned;
  }
  if (!seen) return { ok: false, error: "secret_invalid" };
  return { ok: true, secrets };
}

/**
 * A non-empty column selects plaintext mode, even when the value itself is unusable.
 * Unusable values are omitted so the route fails closed instead of borrowing another binding.
 */
export function plainSecretsFromRow(row: Record<string, unknown>): { active: boolean; secrets: PlainSecretFields } {
  const specs = [
    ["app_secret", "appSecret", "text"],
    ["encrypt_key", "encryptKey", "text"],
    ["verification_token", "verificationToken", "text"],
    ["grok_webhook_url", "grokWebhookUrl", "url"],
    ["grok_webhook_bearer", "grokWebhookBearer", "text"],
  ] as const;
  const secrets: PlainSecretFields = {};
  let active = false;
  for (const [column, field, kind] of specs) {
    const raw = row[column];
    if (typeof raw !== "string" || raw.trim() === "") continue;
    active = true;
    const cleaned = kind === "url" ? cleanWebhookUrl(raw) : cleanSecret(raw);
    if (cleaned) secrets[field] = cleaned;
  }
  return { active, secrets };
}

export function renderPlainBindingSql(identity: PlainIdentity, secrets: PlainSecretFields, nowMs: number): string {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("now_invalid");
  return [
    "INSERT INTO binding_settings (",
    "  binding_id, grok_bot_id, feishu_app_id, feishu_domain, bot_open_id,",
    "  app_secret_env, encrypt_key_env, verification_token_env,",
    "  grok_webhook_url_env, grok_webhook_bearer_env,",
    "  group_response, created_at_ms, updated_at_ms,",
    "  app_secret, encrypt_key, verification_token, grok_webhook_url, grok_webhook_bearer",
    ") VALUES (",
    `  ${sqlText(identity.bindingId)}, ${sqlText(identity.grokBotId)}, ${sqlText(identity.feishuAppId)}, ${sqlText(identity.feishuDomain)}, ${sqlText(identity.botOpenId)},`,
    "  NULL, NULL, NULL, NULL, NULL,",
    `  ${sqlText(identity.groupResponse)}, ${nowMs}, ${nowMs},`,
    `  ${sqlText(secrets.appSecret)}, ${sqlText(secrets.encryptKey)}, ${sqlText(secrets.verificationToken)}, ${sqlText(secrets.grokWebhookUrl)}, ${sqlText(secrets.grokWebhookBearer)}`,
    ");",
  ].join("\n");
}

function cleanSecret(value: unknown, minLength = 1): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length < minLength || trimmed.length > MAX_SECRET_CHARS) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

function cleanWebhookUrl(value: unknown): string | undefined {
  const trimmed = cleanSecret(value);
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

/** Usable MCP bearer, or undefined when the column is empty or not a credential. */
export function normalizeMcpBearer(value: unknown): string | undefined {
  return cleanSecret(value, MIN_MCP_BEARER_LENGTH);
}

/**
 * One UPDATE for an existing binding_settings row.
 * The bearer is a secret. Callers must not commit the returned SQL.
 */
export function renderMcpBearerUpdateSql(bindingId: string, bearer: string, nowMs: number): string {
  if (!BINDING_ID_RE.test(bindingId)) throw new Error("identity_invalid");
  const cleaned = normalizeMcpBearer(bearer);
  if (!cleaned) throw new Error("secret_invalid");
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("now_invalid");
  return [
    "UPDATE binding_settings",
    `SET mcp_http_bearer = ${sqlText(cleaned)}, updated_at_ms = ${nowMs}`,
    `WHERE binding_id = ${sqlText(bindingId)};`,
  ].join("\n");
}

function sqlText(value: string | undefined): string {
  if (value === undefined) return "NULL";
  if (value.includes("\0")) throw new Error("secret_invalid");
  return `'${value.replaceAll("'", "''")}'`;
}
