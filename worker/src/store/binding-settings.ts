import { parseBindingsDocument } from "../config-bindings";
import type { BindingConfig } from "../config";
import { safeJsonForLog } from "../lib/redact";
import {
  PLAIN_SECRET_COLUMNS,
  normalizeMcpBearer,
  normalizePlainSecrets,
  plainSecretsFromRow,
  type PlainSecretFields,
} from "./binding-plain-sql";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OFFICIAL_DOMAINS = new Set(["https://open.feishu.cn", "https://open.larksuite.com"]);
/** Enough for hundreds or a couple of thousand stored bindings. JSON documents stay smaller. */
const MAX_STORED_BINDINGS = 2000;

const SECRET_VALUE_KEYS = [
  "app_secret",
  "encrypt_key",
  "verification_token",
  "webhook_bearer",
  "webhook_url",
  "token",
  "secret",
  "password",
  "feishu_app_secret",
  "grok_webhook_bearer",
  "grok_webhook_url",
  "mcp_http_bearer",
];

const ALLOWED_KEYS = new Set([
  "binding_id",
  "grok_bot_id",
  "feishu_app_id",
  "feishu_domain",
  "bot_open_id",
  "app_secret_env",
  "encrypt_key_env",
  "verification_token_env",
  "grok_webhook_url_env",
  "grok_webhook_bearer_env",
  "group_response",
]);

const ENV_COLUMNS = [
  ["app_secret_env", "app_secret"],
  ["encrypt_key_env", "encrypt_key"],
  ["verification_token_env", "verification_token"],
  ["grok_webhook_url_env", "grok_webhook_url"],
  ["grok_webhook_bearer_env", "grok_webhook_bearer"],
] as const;

export type GroupResponseSetting = "mention" | "all";

/** Non-sensitive binding row. Env fields are Worker secret names, never values. */
export type BindingSettingWrite = {
  bindingId: string;
  grokBotId?: string;
  feishuAppId: string;
  feishuDomain: string;
  botOpenId?: string;
  appSecretEnv?: string;
  encryptKeyEnv?: string;
  verificationTokenEnv?: string;
  grokWebhookUrlEnv?: string;
  grokWebhookBearerEnv?: string;
  groupResponse: GroupResponseSetting;
};

export type StoredBindingSetting = {
  binding: BindingConfig;
  /** Reserved. Ingress does not read this. */
  groupResponse: GroupResponseSetting;
};

export type BindingSettingResult = { ok: true; setting: BindingSettingWrite } | { ok: false; error: string };

type ColumnName = (typeof ENV_COLUMNS)[number][0];

/**
 * Accept one settings object. Secret-value keys and non-env-name secret references are rejected.
 * Nothing is written here.
 */
export function parseBindingSetting(input: unknown): BindingSettingResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "binding_settings_invalid" };
  }
  const row = input as Record<string, unknown>;
  for (const key of Object.keys(row)) {
    if (SECRET_VALUE_KEYS.includes(key)) return { ok: false, error: "binding_settings_secret_value_forbidden" };
    if (!ALLOWED_KEYS.has(key)) return { ok: false, error: "binding_settings_invalid" };
  }
  const groupResponse = row.group_response === undefined ? "mention" : row.group_response;
  if (groupResponse !== "mention" && groupResponse !== "all") {
    return { ok: false, error: "binding_settings_invalid" };
  }
  if (row.feishu_domain !== "https://open.feishu.cn" && row.feishu_domain !== "https://open.larksuite.com") {
    return { ok: false, error: "binding_settings_invalid" };
  }
  if (row.grok_bot_id !== undefined && (typeof row.grok_bot_id !== "string" || !UUID_RE.test(row.grok_bot_id))) {
    return { ok: false, error: "binding_settings_invalid" };
  }

  const secretEnv: Record<string, string> = {};
  const names: Partial<Record<ColumnName, string>> = {};
  for (const [column, secretKey] of ENV_COLUMNS) {
    const value = row[column];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string") return { ok: false, error: "binding_settings_invalid" };
    secretEnv[secretKey] = value;
    names[column] = value;
  }

  const item: Record<string, unknown> = {
    binding_id: row.binding_id,
    feishu_app_id: row.feishu_app_id,
    feishu_domain: row.feishu_domain,
    secret_env: secretEnv,
  };
  if (typeof row.grok_bot_id === "string") item.grok_bot_id = row.grok_bot_id;
  if (row.bot_open_id !== undefined && row.bot_open_id !== null && row.bot_open_id !== "") {
    item.bot_open_id = row.bot_open_id;
  }
  const parsed = parseBindingsDocument(JSON.stringify({ bindings: [item] }), {});
  if (!parsed.ok || !parsed.bindings[0]) {
    if (!parsed.ok && parsed.error === "bindings_secret_value_forbidden") {
      return { ok: false, error: "binding_settings_secret_value_forbidden" };
    }
    return { ok: false, error: "binding_settings_invalid" };
  }
  if (!OFFICIAL_DOMAINS.has(parsed.bindings[0].feishuDomain)) {
    return { ok: false, error: "binding_settings_invalid" };
  }
  const binding = parsed.bindings[0];
  return {
    ok: true,
    setting: {
      bindingId: binding.bindingId,
      grokBotId: binding.grokBotId,
      feishuAppId: binding.feishuAppId,
      feishuDomain: binding.feishuDomain,
      botOpenId: binding.botOpenId,
      appSecretEnv: names.app_secret_env,
      encryptKeyEnv: names.encrypt_key_env,
      verificationTokenEnv: names.verification_token_env,
      grokWebhookUrlEnv: names.grok_webhook_url_env,
      grokWebhookBearerEnv: names.grok_webhook_bearer_env,
      groupResponse,
    },
  };
}

export function bindingFromSetting(
  setting: BindingSettingWrite,
  env: Record<string, string | undefined>
): BindingConfig | undefined {
  const secretEnv: Record<string, string> = {};
  if (setting.appSecretEnv) secretEnv.app_secret = setting.appSecretEnv;
  if (setting.encryptKeyEnv) secretEnv.encrypt_key = setting.encryptKeyEnv;
  if (setting.verificationTokenEnv) secretEnv.verification_token = setting.verificationTokenEnv;
  if (setting.grokWebhookUrlEnv) secretEnv.grok_webhook_url = setting.grokWebhookUrlEnv;
  if (setting.grokWebhookBearerEnv) secretEnv.grok_webhook_bearer = setting.grokWebhookBearerEnv;
  const item: Record<string, unknown> = {
    binding_id: setting.bindingId,
    feishu_app_id: setting.feishuAppId,
    feishu_domain: setting.feishuDomain,
    secret_env: secretEnv,
  };
  if (setting.grokBotId) item.grok_bot_id = setting.grokBotId;
  if (setting.botOpenId) item.bot_open_id = setting.botOpenId;
  const parsed = parseBindingsDocument(JSON.stringify({ bindings: [item] }), env);
  if (!parsed.ok || !parsed.bindings[0]) return undefined;
  return { ...parsed.bindings[0], ingressSecretsIsolated: true };
}

/**
 * Append stored bindings. An id or Feishu app id already present is left untouched.
 */
export function appendStoredBindings(base: BindingConfig[], stored: BindingConfig[]): BindingConfig[] {
  if (stored.length === 0) return base;
  const ids = new Set(base.map((item) => item.bindingId));
  const apps = new Set(base.map((item) => item.feishuAppId));
  const next = base.slice();
  for (const item of stored) {
    if (ids.has(item.bindingId) || apps.has(item.feishuAppId)) continue;
    ids.add(item.bindingId);
    apps.add(item.feishuAppId);
    next.push(item);
  }
  return next;
}

/**
 * Append one settings row whose connection secrets are plaintext columns.
 * *_env names are left null. The identity object must not itself carry secret values.
 */
export async function insertPlainBinding(
  db: D1Database,
  input: unknown,
  secrets: PlainSecretFields,
  nowMs: number
): Promise<{ ok: true } | { ok: false; error: string }> {
  const parsed = parseBindingSetting(input);
  if (!parsed.ok) return parsed;
  const plain = normalizePlainSecrets(secrets);
  if (!plain.ok) return plain;
  const setting = parsed.setting;
  const stored = plain.secrets;
  try {
    await db
      .prepare(
        `INSERT INTO binding_settings (
          binding_id, grok_bot_id, feishu_app_id, feishu_domain, bot_open_id,
          app_secret_env, encrypt_key_env, verification_token_env,
          grok_webhook_url_env, grok_webhook_bearer_env,
          group_response, created_at_ms, updated_at_ms,
          app_secret, encrypt_key, verification_token, grok_webhook_url, grok_webhook_bearer
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .bind(
        setting.bindingId,
        setting.grokBotId ?? null,
        setting.feishuAppId,
        setting.feishuDomain,
        setting.botOpenId ?? null,
        null,
        null,
        null,
        null,
        null,
        setting.groupResponse,
        nowMs,
        nowMs,
        stored.appSecret ?? null,
        stored.encryptKey ?? null,
        stored.verificationToken ?? null,
        stored.grokWebhookUrl ?? null,
        stored.grokWebhookBearer ?? null
      )
      .run();
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.toLowerCase().includes("unique")) return { ok: false, error: "binding_settings_conflict" };
    return { ok: false, error: "binding_secrets_invalid" };
  }
}

export async function insertBindingSetting(
  db: D1Database,
  input: unknown,
  nowMs: number
): Promise<{ ok: true } | { ok: false; error: string }> {
  const parsed = parseBindingSetting(input);
  if (!parsed.ok) return parsed;
  const setting = parsed.setting;
  try {
    await db
      .prepare(
        `INSERT INTO binding_settings (
          binding_id, grok_bot_id, feishu_app_id, feishu_domain, bot_open_id,
          app_secret_env, encrypt_key_env, verification_token_env,
          grok_webhook_url_env, grok_webhook_bearer_env,
          group_response, created_at_ms, updated_at_ms
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .bind(
        setting.bindingId,
        setting.grokBotId ?? null,
        setting.feishuAppId,
        setting.feishuDomain,
        setting.botOpenId ?? null,
        setting.appSecretEnv ?? null,
        setting.encryptKeyEnv ?? null,
        setting.verificationTokenEnv ?? null,
        setting.grokWebhookUrlEnv ?? null,
        setting.grokWebhookBearerEnv ?? null,
        setting.groupResponse,
        nowMs,
        nowMs
      )
      .run();
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.toLowerCase().includes("unique")) return { ok: false, error: "binding_settings_conflict" };
    return { ok: false, error: "binding_settings_invalid" };
  }
}

const SELECT_SETTINGS = `SELECT binding_id, grok_bot_id, feishu_app_id, feishu_domain, bot_open_id,
  app_secret_env, encrypt_key_env, verification_token_env,
  grok_webhook_url_env, grok_webhook_bearer_env, group_response
  FROM binding_settings ORDER BY binding_id ASC`;

const SELECT_SETTINGS_WITH_SECRETS = `SELECT binding_id, grok_bot_id, feishu_app_id, feishu_domain, bot_open_id,
  app_secret_env, encrypt_key_env, verification_token_env,
  grok_webhook_url_env, grok_webhook_bearer_env, group_response,
  app_secret, encrypt_key, verification_token, grok_webhook_url, grok_webhook_bearer
  FROM binding_settings ORDER BY binding_id ASC`;

const SELECT_SETTINGS_WITH_MCP = `SELECT binding_id, grok_bot_id, feishu_app_id, feishu_domain, bot_open_id,
  app_secret_env, encrypt_key_env, verification_token_env,
  grok_webhook_url_env, grok_webhook_bearer_env, group_response,
  app_secret, encrypt_key, verification_token, grok_webhook_url, grok_webhook_bearer,
  mcp_http_bearer
  FROM binding_settings ORDER BY binding_id ASC`;

export async function readStoredBindings(
  db: D1Database,
  env: Record<string, string | undefined>
): Promise<StoredBindingSetting[]> {
  const results = await readSettingRows(db);
  if (!results) return [];
  if (results.length > MAX_STORED_BINDINGS) {
    console.log(safeJsonForLog({ msg: "binding_settings", action: "rejected", detail: "too_many" }));
    return [];
  }
  const stored: StoredBindingSetting[] = [];
  for (const item of results) {
    const row = withoutNulls(item);
    const mcpHttpBearer = takeMcpBearer(row);
    const plain = plainSecretsFromRow(row);
    for (const column of PLAIN_SECRET_COLUMNS) delete row[column];
    const setting = parseBindingSetting(row);
    if (!setting.ok) {
      console.log(safeJsonForLog({ msg: "binding_settings", action: "row_rejected" }));
      continue;
    }
    if (plain.active) {
      const binding = hasPlainSecret(plain.secrets)
        ? bindingFromPlain(setting.setting, plain.secrets)
        : bindingWithoutSecrets(setting.setting);
      stored.push({ binding: withMcpBearer(binding, mcpHttpBearer), groupResponse: setting.setting.groupResponse });
      continue;
    }
    const binding = bindingFromSetting(setting.setting, env);
    if (!binding) {
      console.log(safeJsonForLog({ msg: "binding_settings", action: "row_rejected" }));
      continue;
    }
    stored.push({ binding: withMcpBearer(binding, mcpHttpBearer), groupResponse: setting.setting.groupResponse });
  }
  return stored;
}

/** null means the settings table is missing or unreadable. Callers keep the env binding list. */
async function readSettingRows(db: D1Database): Promise<unknown[] | null> {
  const queries = [SELECT_SETTINGS_WITH_MCP, SELECT_SETTINGS_WITH_SECRETS, SELECT_SETTINGS];
  for (let i = 0; i < queries.length; i += 1) {
    try {
      const query = await db.prepare(queries[i]!).all();
      return query.results ?? [];
    } catch (error) {
      if (missingColumn(error) && i < queries.length - 1) continue;
      if (!missingTable(error)) console.log(safeJsonForLog({ msg: "binding_settings", action: "read_failed" }));
      return null;
    }
  }
  return null;
}

function takeMcpBearer(row: Record<string, unknown>): string | undefined {
  const bearer = normalizeMcpBearer(row.mcp_http_bearer);
  delete row.mcp_http_bearer;
  return bearer;
}

function withMcpBearer(binding: BindingConfig, mcpHttpBearer: string | undefined): BindingConfig {
  if (!mcpHttpBearer) return binding;
  return { ...binding, mcpHttpBearer };
}

function hasPlainSecret(secrets: PlainSecretFields): boolean {
  return Boolean(
    secrets.appSecret || secrets.encryptKey || secrets.verificationToken || secrets.grokWebhookUrl || secrets.grokWebhookBearer
  );
}

function bindingFromPlain(setting: BindingSettingWrite, secrets: PlainSecretFields): BindingConfig {
  return {
    ...bindingWithoutSecrets(setting),
    grokWebhookUrl: secrets.grokWebhookUrl,
    grokWebhookBearer: secrets.grokWebhookBearer,
    feishuAppSecret: secrets.appSecret,
    encryptKey: secrets.encryptKey,
    verificationToken: secrets.verificationToken,
  };
}

function bindingWithoutSecrets(setting: BindingSettingWrite): BindingConfig {
  return {
    bindingId: setting.bindingId,
    grokBotId: setting.grokBotId,
    feishuAppId: setting.feishuAppId,
    feishuDomain: setting.feishuDomain,
    botOpenId: setting.botOpenId,
    directAllowlist: [],
    ingressSecretsIsolated: true,
  };
}

function withoutNulls(item: unknown): Record<string, unknown> {
  if (!item || typeof item !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item as Record<string, unknown>)) {
    if (value !== null && value !== undefined) out[key] = value;
  }
  return out;
}

function missingTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes("no such table");
}

function missingColumn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes("no such column");
}
