import type { BindingConfig } from "../config.js";
import type { GrokWebhookDispatchBody } from "../types.js";

export type WebhookDispatchResult = {
  ok: boolean;
  httpStatus: number;
  error?: string;
  bodySnippet?: string;
};

export type WebhookDispatchDeps = {
  fetchImpl?: typeof fetch;
  dispatchLive: boolean;
};

/**
 * Official Grok Bot routine ingress: POST JSON + Authorization Bearer.
 * @see https://metagrok.io/how-to/trigger-a-grok-bot-routine-with-a-webhook
 */
export async function dispatchGrokRoutineWebhook(
  binding: BindingConfig,
  payload: GrokWebhookDispatchBody,
  deps: WebhookDispatchDeps
): Promise<WebhookDispatchResult> {
  if (!deps.dispatchLive) {
    return { ok: true, httpStatus: 200, bodySnippet: "grok_dispatch_suppressed" };
  }

  const url = binding.grokWebhookUrl;
  const bearer = binding.grokWebhookBearer;
  if (!url || !bearer) {
    return {
      ok: false,
      httpStatus: 0,
      error: "missing_grok_webhook_config",
    };
  }

  const fetchFn = deps.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12_000),
    });
    const text = await res.text();
    return {
      ok: res.ok,
      httpStatus: res.status,
      bodySnippet: text.slice(0, 200),
      error: res.ok ? undefined : "grok_webhook_non_200",
    };
  } catch (e) {
    return {
      ok: false,
      httpStatus: 0,
      error: e instanceof Error ? e.message : "grok_webhook_fetch_failed",
    };
  }
}