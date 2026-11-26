import type { RelayConfig } from "../config";

export function wantsGrokDispatch(config: RelayConfig): boolean {
  return !config.masterDryRun && config.grokDispatchLive;
}

export function wantsFeishuEgress(config: RelayConfig): boolean {
  return !config.masterDryRun && config.feishuEgressLive;
}

/** Live dispatch is controlled only by the four operational switches. */
export function grokDispatchLive(config: RelayConfig, _nowMs: number = Date.now()): boolean {
  return wantsGrokDispatch(config);
}

/** Live Feishu egress is controlled only by the four operational switches. */
export function feishuEgressLive(config: RelayConfig, _nowMs: number = Date.now()): boolean {
  return wantsFeishuEgress(config);
}
