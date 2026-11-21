const SENSITIVE_KEYS = /^(authorization|token|bearer|secret|relay_capability|grok_webhook|password)$/i;

export function redactLogValue(key: string, value: unknown): unknown {
  if (SENSITIVE_KEYS.test(key)) return "[redacted]";
  if (typeof value === "string" && value.startsWith("rcap_")) return "[redacted_capability]";
  if (typeof value === "string" && value.length > 48 && /^[A-Za-z0-9_-]+$/.test(value)) {
    return "[redacted_token_like]";
  }
  return value;
}

export function safeJsonForLog(obj: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = redactLogValue(k, v);
  }
  return JSON.stringify(out);
}