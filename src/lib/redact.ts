const SENSITIVE_KEYS = new Set([
  "relay_capability",
  "grokWebhookBearer",
  "feishuAppSecret",
  "authorization",
  "Authorization",
  "bearer",
  "token",
]);

function redactValue(key: string, value: unknown): unknown {
  if (SENSITIVE_KEYS.has(key)) {
    if (typeof value === "string" && value.length > 8) {
      return `${value.slice(0, 4)}…`;
    }
    return "[redacted]";
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return redactObject(value as Record<string, unknown>);
  }
  return value;
}

function redactObject(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = redactValue(k, v);
  }
  return out;
}

export function safeJsonForLog(payload: Record<string, unknown>): string {
  return JSON.stringify(redactObject(payload));
}