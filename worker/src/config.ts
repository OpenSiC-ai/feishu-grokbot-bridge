import { parseBindingsDocument } from "./config-bindings";
import type { Env } from "./env";
import { parseLiveUntil } from "./lib/live-window";
import type { DirectAllowTarget } from "./relay/direct-target";
import { appendStoredBindings, readStoredBindings } from "./store/binding-settings";

/** Default relay_capability lifetime. Long tasks were outliving the old 15 minute window. */
export const DEFAULT_CAPABILITY_TTL_MS = 7_200_000;

const boolFromEnv = (v: string | undefined, defaultValue: boolean): boolean => {
  if (v === undefined || v === "") return defaultValue;
  return v === "1" || v.toLowerCase() === "true" || v.toLowerCase() === "yes";
};

export type { DirectAllowTarget } from "./relay/direct-target";

export type BindingConfig = {
  bindingId: string;
  grokBotId?: string;
  grokWebhookUrl?: string;
  grokWebhookBearer?: string;
  feishuAppId: string;
  feishuAppSecret?: string;
  feishuDomain: string;
  /** Per-binding ingress secrets. Absent on the single-pilot binding; worker-level values are used. */
  encryptKey?: string;
  verificationToken?: string;
  botOpenId?: string;
  /** Server-side aliases only. IDs come from env names in the bindings document, never from MCP. */
  directAllowlist?: DirectAllowTarget[];
  /**
   * MCP bearer loaded from binding_settings.mcp_http_bearer.
   * Absent on the PILOT_* binding. That caller uses RelayConfig.mcpHttpBearer,
   * which authenticates only as pilot-jiang-sicheng. Never log this value.
   */
  mcpHttpBearer?: string;
  /**
   * Set for a row loaded from binding_settings.
   * Missing ingress secrets do not fall back to worker-level PILOT_* values.
   */
  ingressSecretsIsolated?: boolean;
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
  /**
   * Leftover RELAY_LIVE_UNTIL_MS, if present. Parsed for compatibility only.
   * It is not a gate; missing, expired, or far-future values do not close traffic.
   */
  liveUntilMs: number | null;
  /** Pilot cap for feishu_send_direct. Defaults to 10 when omitted. */
  directHourlyLimit?: number;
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
    capabilityTtlMs: Number(env.RELAY_CAPABILITY_TTL_MS ?? String(DEFAULT_CAPABILITY_TTL_MS)),
    dedupTtlMs: Number(env.RELAY_DEDUP_TTL_MS ?? "86400000"),
    feishuEncryptKey: cleanEnv(env.PILOT_FEISHU_ENCRYPT_KEY),
    feishuVerificationToken: cleanEnv(env.PILOT_FEISHU_VERIFICATION_TOKEN),
    feishuBotOpenId: cleanEnv(env.PILOT_FEISHU_BOT_OPEN_ID),
    liveUntilMs: parseLiveUntil(env.RELAY_LIVE_UNTIL_MS),
    bindings: bindingsFromEnv(env, bindingId),
  };
}

function bindingsFromEnv(env: Env, bindingId: string): BindingConfig[] {
  if (env.RELAY_BINDINGS_JSON !== undefined && env.RELAY_BINDINGS_JSON.trim() !== "") {
    const parsed = parseBindingsDocument(env.RELAY_BINDINGS_JSON, stringEnv(env));
    return parsed.ok ? parsed.bindings : [];
  }
  return [
    {
      bindingId,
      grokBotId: env.PILOT_GROK_BOT_ID,
      grokWebhookUrl: env.PILOT_GROK_WEBHOOK_URL,
      grokWebhookBearer: env.PILOT_GROK_WEBHOOK_BEARER,
      feishuAppId: cleanEnv(env.PILOT_FEISHU_APP_ID) ?? "pilot-feishu-app-placeholder",
      feishuAppSecret: cleanEnv(env.PILOT_FEISHU_APP_SECRET),
      feishuDomain: env.PILOT_FEISHU_DOMAIN ?? "https://open.feishu.cn",
      directAllowlist: [],
    },
  ];
}

/**
 * Env bindings, then any D1 binding_settings rows whose id and app id are new.
 * A missing or empty table leaves the env list unchanged. Invalid RELAY_BINDINGS_JSON
 * stays fail-closed and does not revive rows from the table.
 * Load order is unchanged. A stored row with plaintext secret columns uses only
 * those values. A stored row with none still resolves its *_env names.
 */
export async function loadRelayConfig(env: Env): Promise<RelayConfig> {
  const base = loadWorkerConfig(env);
  const jsonPresent = Boolean(env.RELAY_BINDINGS_JSON?.trim());
  if (jsonPresent && base.bindings.length === 0) return base;
  if (!env.RELAY_DB) return base;
  const stored = await readStoredBindings(env.RELAY_DB, stringEnv(env));
  if (stored.length === 0) return base;
  const bindings = appendStoredBindings(
    base.bindings,
    stored.map((item) => item.binding)
  );
  if (bindings.length === base.bindings.length) return base;
  return { ...base, bindings };
}

function stringEnv(env: Env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}