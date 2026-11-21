import type { BindingConfig } from "../config";
import type { RelayContext } from "../types";

export type FeishuSendResult = {
  ok: boolean;
  dryRun: boolean;
  suppressed?: string;
  feishuMessageId?: string;
  error?: string;
};

export type FeishuReplyDeps = {
  egressLive: boolean;
};

/**
 * Worker pilot: Feishu `im.message.create` is not wired on Workers (no Lark Node SDK).
 * Egress remains config-gated; live Feishu API is a future stage with WebCrypto + REST.
 */
export async function sendFeishuTextReply(
  _binding: BindingConfig,
  _ctx: RelayContext,
  _text: string,
  deps: FeishuReplyDeps
): Promise<FeishuSendResult> {
  if (!deps.egressLive) {
    return { ok: true, dryRun: true, suppressed: "feishu_egress_disabled" };
  }
  return {
    ok: false,
    dryRun: false,
    error: "feishu_live_egress_not_supported_on_workers_pilot",
  };
}