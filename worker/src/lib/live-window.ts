/** Epoch milliseconds. null means missing or illegal, which is closed. */
export type LiveUntilMs = number | null;

/**
 * Only a 13-digit epoch millisecond timestamp is legal.
 * Empty, seconds, ISO text, and other junk are closed.
 * The window is open only while now is strictly before the deadline.
 */
export function parseLiveUntil(raw: string | undefined): LiveUntilMs {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]{12}$/.test(trimmed)) return null;
  const ms = Number(trimmed);
  if (!Number.isFinite(ms)) return null;
  return ms;
}

export function liveWindowOpen(untilMs: LiveUntilMs, nowMs: number): boolean {
  if (untilMs === null || !Number.isFinite(untilMs) || !Number.isFinite(nowMs)) return false;
  return nowMs < untilMs;
}
