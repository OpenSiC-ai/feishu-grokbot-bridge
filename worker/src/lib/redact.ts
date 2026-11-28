/**
 * Key-based redaction. Short values are covered when the key is sensitive.
 * `relay_capability` stays `[redacted]` (same marker as other sensitive keys).
 * Strings that merely start with `rcap_` under some other key stay `[redacted_capability]`.
 */

const SENSITIVE_KEY_NAMES = [
  "authorization",
  "bearer",
  "password",
  "relay_capability",
  "grok_webhook",
  "app_secret",
  "tenant_access_token",
  "access_token",
  "encrypt_key",
  "verification_token",
  "webhook_bearer",
  "secret",
  "token",
  "ciphertext",
  "binding_secrets_key",
];

function normalizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (!normalized) return false;
  return SENSITIVE_KEY_NAMES.some((name) => normalized === name || normalized.endsWith(`_${name}`));
}

export function redactLogValue(key: string, value: unknown): unknown {
  if (isSensitiveKey(key)) return "[redacted]";
  if (Array.isArray(value)) return value.map((item) => redactLogValue("", item));
  if (value && typeof value === "object") {
    const nested: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      nested[childKey] = redactLogValue(childKey, childValue);
    }
    return nested;
  }
  if (typeof value === "string" && value.startsWith("rcap_")) return "[redacted_capability]";
  if (typeof value === "string" && value.length > 48 && /^[A-Za-z0-9_-]+$/.test(value)) {
    return "[redacted_token_like]";
  }
  return value;
}

export function safeJsonForLog(obj: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    out[key] = redactLogValue(key, value);
  }
  return JSON.stringify(out);
}
