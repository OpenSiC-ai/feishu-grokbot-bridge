import type { BindingConfig } from "./config";
import { BINDING_SECRETS_MASTER_ENV } from "./env";
import { CHAT_ID_RE, OPEN_ID_RE, looksLikeRecipientId, normalizeTargetName, type DirectAllowTarget } from "./relay/direct-target";

const BINDING_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;
const BOT_OPEN_ID_RE = /^ou_[A-Za-z0-9]{4,64}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{2,64}$/;
const SECRET_VALUE_KEYS = ["app_secret", "encrypt_key", "verification_token", "webhook_bearer", "webhook_url", "token", "secret"];

export type ParseBindingsResult =
  | { ok: true; bindings: BindingConfig[] }
  | { ok: false; error: string };

type SecretEnv = {
  app_secret?: string;
  encrypt_key?: string;
  verification_token?: string;
  grok_webhook_url?: string;
  grok_webhook_bearer?: string;
};

/**
 * Bindings document. Secret fields are environment variable names, never values.
 * Invalid documents yield no bindings (fail closed).
 */
export function parseBindingsDocument(
  raw: string,
  env: Record<string, string | undefined>
): ParseBindingsResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { ok: false, error: "bindings_json_invalid" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "bindings_json_invalid" };
  }
  const list = (parsed as { bindings?: unknown }).bindings;
  if (!Array.isArray(list) || list.length === 0 || list.length > 20) {
    return { ok: false, error: "bindings_json_invalid" };
  }
  const bindings: BindingConfig[] = [];
  const seenIds = new Set<string>();
  const seenApps = new Set<string>();
  for (const item of list) {
    const row = readBinding(item, env);
    if (!row.ok) return row;
    if (seenIds.has(row.binding.bindingId) || seenApps.has(row.binding.feishuAppId)) {
      return { ok: false, error: "bindings_not_isolated" };
    }
    seenIds.add(row.binding.bindingId);
    seenApps.add(row.binding.feishuAppId);
    bindings.push(row.binding);
  }
  return { ok: true, bindings };
}

function readBinding(
  item: unknown,
  env: Record<string, string | undefined>
): { ok: true; binding: BindingConfig } | { ok: false; error: string } {
  if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, error: "bindings_json_invalid" };
  const row = item as Record<string, unknown>;
  if (SECRET_VALUE_KEYS.some((key) => typeof row[key] === "string")) {
    return { ok: false, error: "bindings_secret_value_forbidden" };
  }
  const bindingId = row.binding_id;
  const appId = row.feishu_app_id;
  const domain = row.feishu_domain;
  if (typeof bindingId !== "string" || !BINDING_ID_RE.test(bindingId)) {
    return { ok: false, error: "bindings_json_invalid" };
  }
  if (typeof appId !== "string" || !APP_ID_RE.test(appId)) return { ok: false, error: "bindings_json_invalid" };
  if (!allowedDomain(domain)) return { ok: false, error: "bindings_json_invalid" };
  const secretEnv = row.secret_env;
  if (!secretEnv || typeof secretEnv !== "object" || Array.isArray(secretEnv)) {
    return { ok: false, error: "bindings_json_invalid" };
  }
  const names = secretEnv as SecretEnv;
  for (const value of Object.values(names)) {
    if (value !== undefined && (typeof value !== "string" || !ENV_NAME_RE.test(value))) {
      return { ok: false, error: "bindings_secret_value_forbidden" };
    }
  }
  const botOpenId = row.bot_open_id;
  if (botOpenId !== undefined && (typeof botOpenId !== "string" || !BOT_OPEN_ID_RE.test(botOpenId))) {
    return { ok: false, error: "bindings_json_invalid" };
  }
  const grokBotId = row.grok_bot_id;
  if (grokBotId !== undefined && typeof grokBotId !== "string") return { ok: false, error: "bindings_json_invalid" };
  const allowlist = parseDirectAllowlist(row.direct_allowlist, env);
  if (!allowlist.ok) return allowlist;
  return {
    ok: true,
    binding: {
      bindingId,
      grokBotId,
      feishuAppId: appId,
      feishuDomain: domain,
      botOpenId,
      grokWebhookUrl: lookup(env, names.grok_webhook_url),
      grokWebhookBearer: lookup(env, names.grok_webhook_bearer),
      feishuAppSecret: lookup(env, names.app_secret),
      encryptKey: lookup(env, names.encrypt_key),
      verificationToken: lookup(env, names.verification_token),
      directAllowlist: allowlist.targets,
    },
  };
}

const LITERAL_ID_KEYS = ["open_id", "chat_id", "receive_id", "user_id", "union_id", "bot_id", "message_id"];

function parseDirectAllowlist(
  raw: unknown,
  env: Record<string, string | undefined>
): { ok: true; targets: DirectAllowTarget[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, targets: [] };
  if (!Array.isArray(raw) || raw.length > 50) return { ok: false, error: "bindings_json_invalid" };
  const targets: DirectAllowTarget[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, error: "bindings_json_invalid" };
    const row = item as Record<string, unknown>;
    if (LITERAL_ID_KEYS.some((key) => typeof row[key] === "string")) {
      return { ok: false, error: "bindings_direct_id_forbidden" };
    }
    const alias = row.alias;
    const kind = row.kind;
    if (typeof alias !== "string" || typeof kind !== "string") return { ok: false, error: "bindings_json_invalid" };
    const normalized = normalizeTargetName(alias);
    if (!normalized || looksLikeRecipientId(alias) || (kind !== "p2p" && kind !== "group")) {
      return { ok: false, error: "bindings_json_invalid" };
    }
    if (seen.has(normalized)) return { ok: false, error: "bindings_direct_alias_duplicate" };
    seen.add(normalized);
    if (kind === "p2p") {
      const envName = row.open_id_env;
      if (typeof envName !== "string" || !ENV_NAME_RE.test(envName)) return { ok: false, error: "bindings_json_invalid" };
      const receiveId = lookup(env, envName);
      if (!receiveId) continue;
      if (!OPEN_ID_RE.test(receiveId)) return { ok: false, error: "bindings_direct_id_invalid" };
      targets.push({ alias: alias.normalize("NFC").trim().replace(/\s+/g, " "), kind, receiveIdType: "open_id", receiveId });
      continue;
    }
    const envName = row.chat_id_env;
    if (typeof envName !== "string" || !ENV_NAME_RE.test(envName)) return { ok: false, error: "bindings_json_invalid" };
    const receiveId = lookup(env, envName);
    if (!receiveId) continue;
    if (!CHAT_ID_RE.test(receiveId)) return { ok: false, error: "bindings_direct_id_invalid" };
    targets.push({
      alias: alias.normalize("NFC").trim().replace(/\s+/g, " "),
      kind,
      receiveIdType: "chat_id",
      receiveId,
      chatId: receiveId,
    });
  }
  return { ok: true, targets };
}

function allowedDomain(domain: unknown): domain is string {
  if (domain === "https://open.feishu.cn" || domain === "https://open.larksuite.com") return true;
  if (typeof domain !== "string") return false;
  try {
    const url = new URL(domain);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    return url.protocol === "http:" && loopback && Boolean(url.port);
  } catch {
    return false;
  }
}

function lookup(env: Record<string, string | undefined>, name: string | undefined): string | undefined {
  if (!name || name === BINDING_SECRETS_MASTER_ENV) return undefined;
  const value = env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}
