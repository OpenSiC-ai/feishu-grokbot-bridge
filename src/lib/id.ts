import { randomBytes, randomUUID } from "node:crypto";

export function newCapabilityToken(): string {
  return `rcap_${randomBytes(24).toString("base64url")}`;
}

export function newCorrelationId(): string {
  return randomUUID();
}

export function inboundDedupKey(feishuAppId: string, messageId: string): string {
  return `in:${feishuAppId}:${messageId}`;
}

export function dispatchDedupKey(feishuAppId: string, messageId: string): string {
  return `wh:${feishuAppId}:${messageId}`;
}

/** One outbound attempt lane per capability; not scoped by caller-supplied idempotency keys. */
export function outboundDedupKey(capabilityToken: string): string {
  return `out:${capabilityToken}:single`;
}