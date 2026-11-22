import type { BindingConfig } from "../config";
import { liveWindowOpen, type LiveUntilMs } from "../lib/live-window";
import type { GrokWebhookDispatchBody } from "../types";

export type WebhookDispatchResult = {
  ok: boolean;
  httpStatus: number;
  error?: string;
  bodySnippet?: string;
};

export type WebhookDispatchDeps = {
  fetchImpl?: typeof fetch;
  dispatchLive: boolean;
  liveUntilMs?: LiveUntilMs;
  nowMs?: () => number;
};

export async function dispatchGrokRoutineWebhook(
  binding: BindingConfig,
  payload: GrokWebhookDispatchBody,
  deps: WebhookDispatchDeps
): Promise<WebhookDispatchResult> {
  if (!deps.dispatchLive) {
    return { ok: true, httpStatus: 200, bodySnippet: "grok_dispatch_suppressed" };
  }
  if (!liveWindowOpen(deps.liveUntilMs ?? null, deps.nowMs?.() ?? Date.now())) {
    return { ok: false, httpStatus: 0, error: "live_window_closed" };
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