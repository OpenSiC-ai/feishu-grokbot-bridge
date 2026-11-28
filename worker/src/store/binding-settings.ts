import { parseBindingsDocument } from "../config-bindings";
import type { BindingConfig } from "../config";
import { BINDING_SECRETS_MASTER_ENV } from "../env";
import { safeJsonForLog } from "../lib/redact";
import {
  openBindingSecrets,
  sealBindingSecrets,
  type BindingConnectionSecrets,
} from "./binding-secrets";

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

const loggedSecretFailures = new Set<string>();

/**
 * Append one settings row and its ciphertext. The settings row has no secret values.
 * A failed ciphertext write removes the settings row just inserted.
 */
export async function insertSealedBinding(
  db: D1Database,
  input: unknown,
  secrets: BindingConnectionSecrets,
  masterKey: string,
  nowMs: number
): Promise<{ ok: true } | { ok: false; error: string }> {
  const parsed = parseBindingSetting(input);
  if (!parsed.ok) return parsed;
  const setting = parsed.setting;
  const sealed = await sealBindingSecrets(masterKey, setting.bindingId, secrets);
  if (!sealed.ok) return sealed;
  const inserted = await insertBindingSetting(db, input, nowMs);
  if (!inserted.ok) return inserted;
  try {
    await db
      .prepare(
        `INSERT INTO binding_secret_ciphertext (binding_id, ciphertext, created_at_ms, updated_at_ms)
         VALUES (?,?,?,?)`
      )
      .bind(setting.bindingId, sealed.ciphertext, nowMs, nowMs)
      .run();
    return { ok: true };
  } catch (error) {
    await db
      .prepare(`DELETE FROM binding_settings WHERE binding_id = ? AND created_at_ms = ?`)
      .bind(setting.bindingId, nowMs)
      .run()
      .catch(() => undefined);
    const message = error instanceof Error ? error.message : String(error);
    if (message.toLowerCase().includes("unique")) return { ok: false, error: "binding_secrets_conflict" };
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

export async function readStoredBindings(
  db: D1Database,
  env: Record<string, string | undefined>
): Promise<StoredBindingSetting[]> {
  let results: unknown[];
  try {
    const query = await db.prepare(SELECT_SETTINGS).all();
    results = query.results ?? [];
  } catch (error) {
    if (!missingTable(error)) {
      console.log(safeJsonForLog({ msg: "binding_settings", action: "read_failed" }));
    }
    return [];
  }
  if (results.length > MAX_STORED_BINDINGS) {
    console.log(safeJsonForLog({ msg: "binding_settings", action: "rejected", detail: "too_many" }));
    return [];
  }
  const ciphertext = await readCiphertextByBinding(db);
  const lookupEnv = envWithoutMasterKey(env);
  const masterKey = env[BINDING_SECRETS_MASTER_ENV];
  const stored: StoredBindingSetting[] = [];
  for (const item of results) {
    const setting = parseBindingSetting(withoutNulls(item));
    if (!setting.ok) {
      console.log(safeJsonForLog({ msg: "binding_settings", action: "row_rejected" }));
      continue;
    }
    const sealed = ciphertext?.get(setting.setting.bindingId);
    if (ciphertext && sealed) {
      const opened = await openSealed(setting.setting.bindingId, sealed, masterKey);
      const binding = opened
        ? bindingFromDecrypted(setting.setting, opened)
        : bindingWithoutSecrets(setting.setting);
      stored.push({ binding, groupResponse: setting.setting.groupResponse });
      continue;
    }
    const binding = bindingFromSetting(setting.setting, lookupEnv);
    if (!binding) {
      console.log(safeJsonForLog({ msg: "binding_settings", action: "row_rejected" }));
      continue;
    }
    stored.push({ binding, groupResponse: setting.setting.groupResponse });
  }
  return stored;
}

/**
 * Ciphertext wins over *_env. A missing or unreadable ciphertext table leaves
 * the map empty or undefined so callers keep the env-secret fallback.
 * undefined means the read failed for a reason other than a missing table.
 */
async function readCiphertextByBinding(db: D1Database): Promise<Map<string, string> | undefined> {
  try {
    const query = await db
      .prepare(`SELECT binding_id, ciphertext FROM binding_secret_ciphertext ORDER BY binding_id ASC`)
      .all();
    const results = query.results ?? [];
    if (results.length > MAX_STORED_BINDINGS) {
      console.log(safeJsonForLog({ msg: "binding_secrets", action: "rejected", detail: "too_many" }));
      return undefined;
    }
    const map = new Map<string, string>();
    for (const item of results) {
      if (!item || typeof item !== "object") continue;
      const row = item as { binding_id?: unknown; ciphertext?: unknown };
      if (typeof row.binding_id !== "string" || typeof row.ciphertext !== "string") continue;
      const token = row.ciphertext.trim();
      if (token) map.set(row.binding_id, token);
    }
    return map;
  } catch (error) {
    if (missingTable(error)) return new Map();
    console.log(safeJsonForLog({ msg: "binding_secrets", action: "read_failed" }));
    return undefined;
  }
}

async function openSealed(
  bindingId: string,
  ciphertext: string,
  masterKey: string | undefined
): Promise<BindingConnectionSecrets | undefined> {
  if (!masterKey?.trim()) {
    logSecretFailure("master_key_missing", bindingId);
    return undefined;
  }
  const opened = await openBindingSecrets(masterKey, bindingId, ciphertext);
  if (!opened.ok) {
    logSecretFailure(opened.error === "master_key_invalid" ? "master_key_invalid" : "decrypt_failed", bindingId);
    return undefined;
  }
  return opened.secrets;
}

function logSecretFailure(action: string, bindingId: string): void {
  const key = `${action}:${bindingId}`;
  if (loggedSecretFailures.has(key)) return;
  loggedSecretFailures.add(key);
  console.log(safeJsonForLog({ msg: "binding_secrets", action, binding_id: bindingId }));
}

function bindingFromDecrypted(setting: BindingSettingWrite, secrets: BindingConnectionSecrets): BindingConfig {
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

function envWithoutMasterKey(env: Record<string, string | undefined>): Record<string, string | undefined> {
  if (!(BINDING_SECRETS_MASTER_ENV in env)) return env;
  const copy = { ...env };
  delete copy[BINDING_SECRETS_MASTER_ENV];
  return copy;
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
