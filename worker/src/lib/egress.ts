import type { RelayConfig } from "../config";
import { liveWindowOpen } from "./live-window";

export function wantsGrokDispatch(config: RelayConfig): boolean {
  return !config.masterDryRun && config.grokDispatchLive;
}

export function wantsFeishuEgress(config: RelayConfig): boolean {
  return !config.masterDryRun && config.feishuEgressLive;
}

export function grokDispatchLive(config: RelayConfig, nowMs: number = Date.now()): boolean {
  return wantsGrokDispatch(config) && liveWindowOpen(config.liveUntilMs, nowMs);
}

export function feishuEgressLive(config: RelayConfig, nowMs: number = Date.now()): boolean {
  return wantsFeishuEgress(config) && liveWindowOpen(config.liveUntilMs, nowMs);
}