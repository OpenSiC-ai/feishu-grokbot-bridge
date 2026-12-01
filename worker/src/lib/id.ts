function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function newCapabilityToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return `rcap_${base64url(bytes)}`;
}

export function newCorrelationId(): string {
  return crypto.randomUUID();
}

export function inboundDedupKey(feishuAppId: string, messageId: string): string {
  return `in:${feishuAppId}:${messageId}`;
}

export function dispatchDedupKey(feishuAppId: string, messageId: string): string {
  return `wh:${feishuAppId}:${messageId}`;
}

export function outboundDedupKey(capabilityToken: string): string {
  return `out:${capabilityToken}:single`;
}
export function directOutboundDedupKey(bindingId: string, idempotencyKey: string): string {
  return `direct:${bindingId}:${idempotencyKey}`;
}

export function directHourBucket(nowMs: number): number {
  return Math.floor(nowMs / 3_600_000);
}

/**
 * One Feishu-envelope reminder per open challenge. Reuses inbound_dedup.
 * The key is the challenge row's created_at, not the digits.
 */
export function ownerNotifyKey(bindingId: string, createdAtMs: number): string {
  return `owner-notify:${bindingId}:${createdAtMs}`;
}
