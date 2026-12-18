import type { BindingConfig } from "../config";
import type { LiveUntilMs } from "../lib/live-window";
import type { GrokTaskDispatchBody, GrokTasklistPatrolDispatchBody, GrokWebhookDispatchBody } from "../types";

export type WebhookDispatchResult = {
  ok: boolean;
  httpStatus: number;
  error?: string;
  bodySnippet?: string;
};

export type WebhookDispatchDeps = {
  fetchImpl?: typeof fetch;
  dispatchLive: boolean;
  /** Ignored. Time-window gating has been removed. */
  liveUntilMs?: LiveUntilMs;
  nowMs?: () => number;
};

export async function dispatchGrokRoutineWebhook(
  binding: BindingConfig,
  payload: GrokWebhookDispatchBody | GrokTaskDispatchBody | GrokTasklistPatrolDispatchBody,
  deps: WebhookDispatchDeps
): Promise<WebhookDispatchResult> {
  if (!deps.dispatchLive) {
    return { ok: true, httpStatus: 200, bodySnippet: "grok_dispatch_suppressed" };
  }

  const url = binding.grokWebhookUrl;
  const bearer = binding.grokWebhookBearer;
  if (!url || !bearer) {
    return { ok: false, httpStatus: 0, error: "missing_grok_webhook_config" };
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