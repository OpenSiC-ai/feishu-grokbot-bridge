/** Epoch milliseconds. Parsing is retained only for leftover env compatibility. */
export type LiveUntilMs = number | null;

/**
 * Time-window gating has been removed. Ingress, egress, and dispatch
 * no longer consult RELAY_LIVE_UNTIL_MS. A missing, expired, or far-future
 * (for example 2100-01-01) value must not close traffic.
 *
 * This parser is kept so leftover bindings can still be read, but the
 * result is never used as a gate.
 */
export function parseLiveUntil(raw: string | undefined): LiveUntilMs {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]{12}$/.test(trimmed)) return null;
  const ms = Number(trimmed);
  if (!Number.isFinite(ms)) return null;
  return ms;
}

/**
 * Always true. Deprecated as a gate: healthz may still expose
 * `live_window_open`, which stays true and does not control traffic.
 * Arguments are ignored, including a production value of 4102444800000.
 */
export function liveWindowOpen(_untilMs?: LiveUntilMs, _nowMs?: number): boolean {
  return true;
}
