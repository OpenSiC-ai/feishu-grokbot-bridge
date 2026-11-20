import { z } from "zod";

const boolFromEnv = (v: string | undefined, defaultValue: boolean): boolean => {
  if (v === undefined || v === "") return defaultValue;
  return v === "1" || v.toLowerCase() === "true" || v.toLowerCase() === "yes";
};

const BindingSchema = z.object({
  bindingId: z.string().min(1),
  grokBotId: z.string().uuid().optional(),
  grokWebhookUrl: z.string().url().optional(),
  grokWebhookBearer: z.string().optional(),
  feishuAppId: z.string().min(1),
  feishuAppSecret: z.string().optional(),
  feishuBotOpenId: z.string().min(1),
  feishuVerificationToken: z.string().min(1),
  feishuEncryptKey: z.string().optional(),
  feishuDomain: z.string().url(),
});

const ConfigSchema = z.object({
  /** When true, forces grokDispatchLive and feishuEgressLive off regardless of sub-flags. */
  masterDryRun: z.boolean(),
  grokDispatchLive: z.boolean(),
  feishuEgressLive: z.boolean(),
  httpPort: z.number().int().positive(),
  mcpHttpBearer: z.string().min(16),
  sqlitePath: z.string().min(1),
  enableAcceptanceFixture: z.boolean(),
  bindings: z.array(BindingSchema).min(1),
  capabilityTtlMs: z.number().int().positive(),
  dedupTtlMs: z.number().int().positive(),
});

export type RelayConfig = z.infer<typeof ConfigSchema>;
export type BindingConfig = RelayConfig["bindings"][number];

function parseBindingFromEnv(index: number): BindingConfig | null {
  const prefix = `RELAY_BINDING_${index}_`;
  const bindingId = process.env[`${prefix}ID`];
  const feishuAppId = process.env[`${prefix}FEISHU_APP_ID`];
  if (!bindingId || !feishuAppId) return null;

  const verificationToken = process.env[`${prefix}FEISHU_VERIFICATION_TOKEN`];
  const botOpenId = process.env[`${prefix}FEISHU_BOT_OPEN_ID`];
  if (!verificationToken || !botOpenId) return null;

  return {
    bindingId,
    grokBotId: process.env[`${prefix}GROK_BOT_ID`],
    grokWebhookUrl: process.env[`${prefix}GROK_WEBHOOK_URL`],
    grokWebhookBearer: process.env[`${prefix}GROK_WEBHOOK_BEARER`],
    feishuAppId,
    feishuAppSecret: process.env[`${prefix}FEISHU_APP_SECRET`],
    feishuBotOpenId: botOpenId,
    feishuVerificationToken: verificationToken,
    feishuEncryptKey: process.env[`${prefix}FEISHU_ENCRYPT_KEY`],
    feishuDomain: process.env[`${prefix}FEISHU_DOMAIN`] ?? "https://open.feishu.cn",
  };
}

export type LoadConfigOptions = {
  env?: NodeJS.ProcessEnv;
  /** Test harness only: skip strict pilot startup validation. */
  testMode?: boolean;
};

export function loadConfig(opts: LoadConfigOptions = {}): RelayConfig {
  const env = opts.env ?? process.env;
  const bindings: BindingConfig[] = [];
  for (let i = 0; i < 16; i++) {
    const b = parseBindingFromEnv(i);
    if (b) bindings.push(b);
  }

  if (bindings.length === 0) {
    const verificationToken =
      env.PILOT_FEISHU_VERIFICATION_TOKEN ?? (opts.testMode ? "test-verification-token" : undefined);
    const botOpenId = env.PILOT_FEISHU_BOT_OPEN_ID ?? (opts.testMode ? "ou_pilot_bot_open_id" : undefined);
    if (!verificationToken || !botOpenId) {
      throw new Error("pilot_feishu_verification_and_bot_open_id_required");
    }
    bindings.push({
      bindingId: "pilot-jiang-sicheng",
      grokBotId: "3d97dad9-8a42-4cce-8c47-45d2bb72906d",
      feishuAppId: env.PILOT_FEISHU_APP_ID ?? "pilot-feishu-app-placeholder",
      feishuBotOpenId: botOpenId,
      feishuVerificationToken: verificationToken,
      feishuDomain: "https://open.feishu.cn",
      grokWebhookUrl: env.PILOT_GROK_WEBHOOK_URL,
      grokWebhookBearer: env.PILOT_GROK_WEBHOOK_BEARER,
      feishuAppSecret: env.PILOT_FEISHU_APP_SECRET,
      feishuEncryptKey: env.PILOT_FEISHU_ENCRYPT_KEY,
    });
  }

  const mcpBearer =
    env.RELAY_MCP_HTTP_BEARER ?? (opts.testMode ? "test-mcp-bearer-secret-32chars" : undefined);
  if (!mcpBearer) {
    throw new Error("RELAY_MCP_HTTP_BEARER required");
  }

  const masterDryRun = boolFromEnv(env.RELAY_DRY_RUN, true);
  const raw = {
    masterDryRun,
    grokDispatchLive: masterDryRun ? false : boolFromEnv(env.RELAY_GROK_DISPATCH_LIVE, false),
    feishuEgressLive: masterDryRun ? false : boolFromEnv(env.RELAY_FEISHU_EGRESS_LIVE, false),
    httpPort: Number(env.RELAY_HTTP_PORT ?? "8780"),
    mcpHttpBearer: mcpBearer,
    sqlitePath: env.RELAY_SQLITE_PATH ?? "./data/relay.sqlite",
    enableAcceptanceFixture: boolFromEnv(env.RELAY_ENABLE_ACCEPTANCE_FIXTURE, true),
    bindings,
    capabilityTtlMs: Number(env.RELAY_CAPABILITY_TTL_MS ?? String(15 * 60 * 1000)),
    dedupTtlMs: Number(env.RELAY_DEDUP_TTL_MS ?? String(24 * 60 * 60 * 1000)),
  };

  return ConfigSchema.parse(raw);
}

export function bindingForFeishuApp(
  config: RelayConfig,
  feishuAppId: string
): BindingConfig | undefined {
  return config.bindings.find((b) => b.feishuAppId === feishuAppId);
}