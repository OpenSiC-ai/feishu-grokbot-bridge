import * as lark from "@larksuiteoapi/node-sdk";
import type { BindingConfig } from "../config.js";
import type { RelayContext } from "../types.js";

export type FeishuSendResult = {
  ok: boolean;
  dryRun: boolean;
  suppressed?: string;
  feishuMessageId?: string;
  error?: string;
};

export type FeishuReplyDeps = {
  /** Server config only; must not be derived from tool args or model output. */
  egressLive: boolean;
  clientFactory?: (binding: BindingConfig) => lark.Client | null;
};

function defaultClient(binding: BindingConfig): lark.Client | null {
  if (!binding.feishuAppId || !binding.feishuAppSecret) return null;
  return new lark.Client({
    appId: binding.feishuAppId,
    appSecret: binding.feishuAppSecret,
    domain: binding.feishuDomain,
    appType: lark.AppType.SelfBuild,
  });
}

export async function sendFeishuTextReply(
  binding: BindingConfig,
  ctx: RelayContext,
  text: string,
  deps: FeishuReplyDeps
): Promise<FeishuSendResult> {
  if (!deps.egressLive) {
    return { ok: true, dryRun: true, suppressed: "feishu_egress_disabled" };
  }

  const client = (deps.clientFactory ?? defaultClient)(binding);
  if (!client) {
    return { ok: false, dryRun: false, error: "missing_feishu_app_credentials" };
  }

  try {
    const res = await client.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: ctx.chatId,
        msg_type: "text",
        content: JSON.stringify({ text }),
        ...(ctx.rootId ? { root_id: ctx.rootId } : {}),
      },
    });
    const feishuMessageId =
      typeof res === "object" && res && "data" in res
        ? (res as { data?: { message_id?: string } }).data?.message_id
        : undefined;
    return { ok: true, dryRun: false, feishuMessageId };
  } catch (e) {
    return {
      ok: false,
      dryRun: false,
      error: e instanceof Error ? e.message : "feishu_send_failed",
    };
  }
}