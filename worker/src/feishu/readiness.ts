import type { BindingConfig, RelayConfig } from "../config";

/** Shipped placeholder in wrangler.toml. A real Feishu app id looks like cli_xxx. */
export const FEISHU_PLACEHOLDER_APP_ID = "pilot-feishu-app-placeholder";

const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;
const BOT_OPEN_ID_RE = /^ou_[A-Za-z0-9]{4,64}$/;
const MIN_SECRET_LENGTH = 8;

export type FeishuIngressStatus = "fail_closed" | "configured_unverified";

export type FeishuIngressReadiness = {
  status: FeishuIngressStatus;
  /** This process never reports a live Feishu connection. URL check success is Feishu's console, not this flag. */
  live_feishu_verified: false;
  blockers: string[];
  detail: string;
};

function usableSecret(value: string | undefined): boolean {
  return Boolean(value && value.length >= MIN_SECRET_LENGTH);
}

function appIdReady(appId: string | undefined): boolean {
  return Boolean(appId && appId !== FEISHU_PLACEHOLDER_APP_ID && APP_ID_RE.test(appId));
}

export function bindingIngressSecrets(
  config: RelayConfig,
  binding: BindingConfig | undefined
): { encryptKey?: string; verificationToken?: string; botOpenId?: string; isolated: boolean } {
  if (binding?.ingressSecretsIsolated) {
    return {
      isolated: true,
      encryptKey: binding.encryptKey,
      verificationToken: binding.verificationToken,
      botOpenId: binding.botOpenId,
    };
  }
  return {
    isolated: false,
    encryptKey: binding?.encryptKey ?? config.feishuEncryptKey,
    verificationToken: binding?.verificationToken ?? config.feishuVerificationToken,
    botOpenId: binding?.botOpenId ?? config.feishuBotOpenId,
  };
}

export function describeFeishuIngress(config: RelayConfig, binding?: BindingConfig): FeishuIngressReadiness {
  const target = binding ?? config.bindings[0];
  const secrets = bindingIngressSecrets(config, target);
  const blockers: string[] = [];
  const encryptKey = secrets.encryptKey;
  const verificationToken = secrets.verificationToken;
  const botOpenId = secrets.botOpenId;
  if (!usableSecret(encryptKey)) blockers.push(secrets.isolated ? "binding_encrypt_key" : "PILOT_FEISHU_ENCRYPT_KEY");
  if (!usableSecret(verificationToken)) {
    blockers.push(secrets.isolated ? "binding_verification_token" : "PILOT_FEISHU_VERIFICATION_TOKEN");
  }
  if (!appIdReady(target?.feishuAppId)) blockers.push(secrets.isolated ? "binding_feishu_app_id" : "PILOT_FEISHU_APP_ID");
  if (!botOpenId || !BOT_OPEN_ID_RE.test(botOpenId)) {
    blockers.push(secrets.isolated ? "binding_bot_open_id" : "PILOT_FEISHU_BOT_OPEN_ID");
  }

  if (blockers.length > 0) {
    return {
      status: "fail_closed",
      live_feishu_verified: false,
      blockers,
      detail:
        "Required Feishu ingress settings are missing or still placeholders. The events route is fail-closed. This is not a live Feishu connection.",
    };
  }

  return {
    status: "configured_unverified",
    live_feishu_verified: false,
    blockers: [],
    detail:
      "Encrypt key, verification token, app id, and bot open_id are present. live_feishu_verified stays false; no Feishu handshake is claimed.",
  };
}

export type FeishuBindingHealth = {
  binding_id: string;
  feishu_crypto_ingress: FeishuIngressReadiness;
  feishu_app_secret_present: boolean;
};

/** One readiness row per loaded binding. Does not include secrets, tokens, or open_id. */
export function describeFeishuBindings(config: RelayConfig): FeishuBindingHealth[] {
  return config.bindings.map((binding) => ({
    binding_id: binding.bindingId,
    feishu_crypto_ingress: describeFeishuIngress(config, binding),
    feishu_app_secret_present: Boolean(binding.feishuAppSecret),
  }));
}
