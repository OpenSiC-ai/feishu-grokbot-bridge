import type { Env } from "./env";

const boolFromEnv = (v: string | undefined, defaultValue: boolean): boolean => {
  if (v === undefined || v === "") return defaultValue;
  return v === "1" || v.toLowerCase() === "true" || v.toLowerCase() === "yes";
};

export type BindingConfig = {
  bindingId: string;
  grokBotId?: string;
  grokWebhookUrl?: string;
  grokWebhookBearer?: string;
  feishuAppId: string;
  feishuAppSecret?: string;
  feishuDomain: string;
};

export type RelayConfig = {
  masterDryRun: boolean;
  grokDispatchLive: boolean;
  feishuEgressLive: boolean;
  mcpHttpBearer: string;
  enablePilotSyntheticIngress: boolean;
  capabilityTtlMs: number;
  dedupTtlMs: number;
  bindings: BindingConfig[];
  /** Trimmed. Absent when the Worker secret is unset. Never logged. */
  feishuEncryptKey?: string;
  feishuVerificationToken?: string;
  feishuBotOpenId?: string;
};

function cleanEnv(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}

export function loadWorkerConfig(env: Env): RelayConfig {
  const masterDryRun = boolFromEnv(env.RELAY_DRY_RUN, true);
  const bindingId = env.PILOT_BINDING_ID ?? "pilot-jiang-sicheng";
  return {
    masterDryRun,
    grokDispatchLive: masterDryRun ? false : boolFromEnv(env.RELAY_GROK_DISPATCH_LIVE, false),
    feishuEgressLive: masterDryRun ? false : boolFromEnv(env.RELAY_FEISHU_EGRESS_LIVE, false),
    mcpHttpBearer: env.RELAY_MCP_HTTP_BEARER,
    enablePilotSyntheticIngress: boolFromEnv(env.ENABLE_PILOT_SYNTHETIC_INGRESS, false),
    capabilityTtlMs: Number(env.RELAY_CAPABILITY_TTL_MS ?? "900000"),
    dedupTtlMs: Number(env.RELAY_DEDUP_TTL_MS ?? "86400000"),
    feishuEncryptKey: cleanEnv(env.PILOT_FEISHU_ENCRYPT_KEY),
    feishuVerificationToken: cleanEnv(env.PILOT_FEISHU_VERIFICATION_TOKEN),
    feishuBotOpenId: cleanEnv(env.PILOT_FEISHU_BOT_OPEN_ID),
    bindings: [
      {
        bindingId,
        grokBotId: env.PILOT_GROK_BOT_ID,
        grokWebhookUrl: env.PILOT_GROK_WEBHOOK_URL,
        grokWebhookBearer: env.PILOT_GROK_WEBHOOK_BEARER,
        feishuAppId: cleanEnv(env.PILOT_FEISHU_APP_ID) ?? "pilot-feishu-app-placeholder",
        feishuAppSecret: cleanEnv(env.PILOT_FEISHU_APP_SECRET),
        feishuDomain: env.PILOT_FEISHU_DOMAIN ?? "https://open.feishu.cn",
      },
    ],
  };
}