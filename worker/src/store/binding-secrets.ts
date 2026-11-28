/**
 * Envelope for per-binding connection secrets.
 * AES-256-GCM, 12-byte IV, AAD bound to the binding id.
 * Stored text is `v1.` plus base64url(iv || ciphertext || tag). Never plaintext.
 * The only Worker secret involved is RELAY_BINDING_SECRETS_KEY (32 raw bytes, base64).
 */

const textEncoder = new TextEncoder();
const IV_BYTES = 12;
const KEY_BYTES = 32;
const MAX_SECRET_CHARS = 4096;
const MAX_CIPHERTEXT_CHARS = 32768;

const PAYLOAD_FIELDS = [
  ["app_secret", "appSecret"],
  ["encrypt_key", "encryptKey"],
  ["verification_token", "verificationToken"],
  ["grok_webhook_url", "grokWebhookUrl"],
  ["grok_webhook_bearer", "grokWebhookBearer"],
] as const;

type PayloadKey = (typeof PAYLOAD_FIELDS)[number][0];
type SecretKey = (typeof PAYLOAD_FIELDS)[number][1];

export type BindingConnectionSecrets = Partial<Record<SecretKey, string>>;

export type SealIdentity = {
  bindingId: string;
  grokBotId?: string;
  feishuAppId: string;
  feishuDomain: string;
  botOpenId: string;
  groupResponse: "mention" | "all";
};

const BINDING_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;
const BOT_OPEN_ID_RE = /^ou_[A-Za-z0-9]{4,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CIPHERTEXT_RE = /^v1\.[A-Za-z0-9_-]{37,32764}$/;
const OFFICIAL_DOMAINS = new Set(["https://open.feishu.cn", "https://open.larksuite.com"]);

const openCache = new Map<string, BindingConnectionSecrets>();
const CACHE_MAX = 2000;

export function validateSealIdentity(input: {
  bindingId: string;
  grokBotId?: string;
  feishuAppId: string;
  feishuDomain: string;
  botOpenId: string;
  groupResponse?: string;
}): { ok: true; identity: SealIdentity } | { ok: false; error: "identity_invalid" } {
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

export async function sealBindingSecrets(
  masterKey: string,
  bindingId: string,
  secrets: BindingConnectionSecrets
): Promise<{ ok: true; ciphertext: string } | { ok: false; error: "master_key_invalid" | "secret_invalid" }> {
  const keyBytes = decodeMasterKey(masterKey);
  if (!keyBytes) return { ok: false, error: "master_key_invalid" };
  if (!BINDING_ID_RE.test(bindingId)) return { ok: false, error: "secret_invalid" };
  const normalized = normalizeSecrets(secrets, masterKey);
  if (!normalized) return { ok: false, error: "secret_invalid" };
  const payload: Partial<Record<PayloadKey, string>> = {};
  for (const [wire, field] of PAYLOAD_FIELDS) {
    const value = normalized[field];
    if (value) payload[wire] = value;
  }
  if (Object.keys(payload).length === 0) return { ok: false, error: "secret_invalid" };
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad(bindingId) },
      key,
      textEncoder.encode(JSON.stringify(payload))
    )
  );
  const packed = new Uint8Array(iv.byteLength + cipher.byteLength);
  packed.set(iv, 0);
  packed.set(cipher, iv.byteLength);
  const ciphertext = `v1.${bytesToBase64Url(packed)}`;
  if (!CIPHERTEXT_RE.test(ciphertext) || ciphertext.length > MAX_CIPHERTEXT_CHARS) {
    return { ok: false, error: "secret_invalid" };
  }
  return { ok: true, ciphertext };
}

export async function openBindingSecrets(
  masterKey: string,
  bindingId: string,
  ciphertext: string
): Promise<{ ok: true; secrets: BindingConnectionSecrets } | { ok: false; error: "master_key_invalid" | "decrypt_failed" }> {
  const trimmedKey = masterKey.trim();
  const token = ciphertext.trim();
  if (!trimmedKey) return { ok: false, error: "master_key_invalid" };
  const keyId = await sha256Hex(trimmedKey);
  const cacheKey = `${keyId}:${bindingId}:${token}`;
  const cached = openCache.get(cacheKey);
  if (cached) return { ok: true, secrets: { ...cached } };
  const keyBytes = decodeMasterKey(trimmedKey);
  if (!keyBytes || !BINDING_ID_RE.test(bindingId) || !CIPHERTEXT_RE.test(token)) {
    return { ok: false, error: keyBytes ? "decrypt_failed" : "master_key_invalid" };
  }
  let plain: string;
  try {
    const packed = base64UrlToBytes(token.slice(3));
    if (packed.byteLength < IV_BYTES + 16) return { ok: false, error: "decrypt_failed" };
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["decrypt"]);
    const decoded = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: packed.slice(0, IV_BYTES), additionalData: aad(bindingId) },
      key,
      packed.slice(IV_BYTES)
    );
    plain = new TextDecoder().decode(decoded);
  } catch {
    return { ok: false, error: "decrypt_failed" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(plain) as unknown;
  } catch {
    return { ok: false, error: "decrypt_failed" };
  }
  const secrets = secretsFromPayload(parsed, trimmedKey);
  if (!secrets) return { ok: false, error: "decrypt_failed" };
  remember(cacheKey, secrets);
  return { ok: true, secrets: { ...secrets } };
}

export function renderSealedBindingSql(identity: SealIdentity, ciphertext: string, nowMs: number): string {
  if (!CIPHERTEXT_RE.test(ciphertext)) throw new Error("ciphertext_invalid");
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("now_invalid");
  const bot = sqlText(identity.grokBotId);
  return [
    "INSERT INTO binding_settings (",
    "  binding_id, grok_bot_id, feishu_app_id, feishu_domain, bot_open_id,",
    "  app_secret_env, encrypt_key_env, verification_token_env,",
    "  grok_webhook_url_env, grok_webhook_bearer_env,",
    "  group_response, created_at_ms, updated_at_ms",
    ") VALUES (",
    `  ${sqlText(identity.bindingId)}, ${bot}, ${sqlText(identity.feishuAppId)}, ${sqlText(identity.feishuDomain)}, ${sqlText(identity.botOpenId)},`,
    "  NULL, NULL, NULL, NULL, NULL,",
    `  ${sqlText(identity.groupResponse)}, ${nowMs}, ${nowMs}`,
    ");",
    "INSERT INTO binding_secret_ciphertext (",
    "  binding_id, ciphertext, created_at_ms, updated_at_ms",
    ") VALUES (",
    `  ${sqlText(identity.bindingId)}, ${sqlText(ciphertext)}, ${nowMs}, ${nowMs}`,
    ");",
  ].join("\n");
}

function remember(cacheKey: string, secrets: BindingConnectionSecrets): void {
  if (openCache.has(cacheKey)) openCache.delete(cacheKey);
  openCache.set(cacheKey, { ...secrets });
  while (openCache.size > CACHE_MAX) {
    const oldest = openCache.keys().next().value;
    if (oldest === undefined) break;
    openCache.delete(oldest);
  }
}

function secretsFromPayload(parsed: unknown, masterKey: string): BindingConnectionSecrets | undefined {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const row = parsed as Record<string, unknown>;
  const allowed = new Set<string>(PAYLOAD_FIELDS.map(([wire]) => wire));
  for (const key of Object.keys(row)) {
    if (!allowed.has(key)) return undefined;
  }
  const secrets: BindingConnectionSecrets = {};
  for (const [wire, field] of PAYLOAD_FIELDS) {
    if (row[wire] === undefined) continue;
    const value = wire === "grok_webhook_url" ? cleanWebhookUrl(row[wire]) : cleanSecret(row[wire]);
    if (!value || value === masterKey) return undefined;
    secrets[field] = value;
  }
  if (Object.keys(secrets).length === 0) return undefined;
  return secrets;
}

function normalizeSecrets(secrets: BindingConnectionSecrets, masterKey: string): BindingConnectionSecrets | undefined {
  const master = masterKey.trim();
  const out: BindingConnectionSecrets = {};
  for (const [, field] of PAYLOAD_FIELDS) {
    const raw = secrets[field];
    if (raw === undefined) continue;
    const value = field === "grokWebhookUrl" ? cleanWebhookUrl(raw) : cleanSecret(raw);
    if (!value || value === master) return undefined;
    out[field] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function cleanSecret(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_SECRET_CHARS) return undefined;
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

function aad(bindingId: string): Uint8Array {
  return textEncoder.encode(`binding-secrets.v1.${bindingId}`);
}

function decodeMasterKey(raw: string): Uint8Array | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return undefined;
  try {
    const bytes = decodeBase64Flexible(trimmed);
    return bytes.byteLength === KEY_BYTES ? bytes : undefined;
  } catch {
    return undefined;
  }
}

function decodeBase64Flexible(value: string): Uint8Array {
  const compact = value.replaceAll("-", "+").replaceAll("_", "/").replaceAll("=", "");
  if (!/^[A-Za-z0-9+/]+$/.test(compact)) throw new Error("alphabet");
  const padded = compact + "=".repeat((4 - (compact.length % 4)) % 4);
  return base64ToBytes(padded);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function base64UrlToBytes(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("alphabet");
  return decodeBase64Flexible(value);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", textEncoder.encode(value)));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function sqlText(value: string | undefined): string {
  if (value === undefined) return "NULL";
  if (value.includes("\0")) throw new Error("identity_invalid");
  return `'${value.replaceAll("'", "''")}'`;
}
