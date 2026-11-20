import type { RelayConfig } from "../config.js";

export function grokDispatchLive(config: RelayConfig): boolean {
  return !config.masterDryRun && config.grokDispatchLive;
}

export function feishuEgressLive(config: RelayConfig): boolean {
  return !config.masterDryRun && config.feishuEgressLive;
}