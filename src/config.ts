import { z } from "zod";

const boolFromEnv = (v: string | undefined, defaultValue: boolean): boolean => {
  if (v === undefined || v === "") return defaultValue;
  return v === "1" || v.toLowerCase() === "true" || v.toLowerCase() === "yes";
};

const ConfigSchema = z.object({
  /** Default true: never call live Feishu or Grok webhook URLs in this process. */
  relayDryRun: z.boolean(),
  httpPort: z.number().int().positive(),
  /** Shared secret for inbound MCP HTTP (transport only — not per-request caller identity). */
  mcpHttpBearer: z.string().optional(),
  mcpMode: z.enum(["stdio", "http", "both"]),
  /** Pilot mapping: one Feishu tenant app → one Grok Bot routine webhook. */
  bindings: z.array(
    z.object({
      bindingId: z.string().min(1),
      grokBotId: z.string().uuid().optional(),
      grokWebhookUrl: z.string().url().optional(),
      grokWebhookBearer: z.string().optional(),
      feishuAppId: z.string().min(1),
      feishuAppSecret: z.string().optional(),
      feishuVerificationToken: z.string().optional(),
      feishuEncryptKey: z.string().optional(),
      /** China Open Platform default. Override only with justification. */
      feishuDomain: z.string().url(),
    })
  ),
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

  return {
    bindingId,
    grokBotId: process.env[`${prefix}GROK_BOT_ID`],
    grokWebhookUrl: process.env[`${prefix}GROK_WEBHOOK_URL`],
    grokWebhookBearer: process.env[`${prefix}GROK_WEBHOOK_BEARER`],
    feishuAppId,
    feishuAppSecret: process.env[`${prefix}FEISHU_APP_SECRET`],
    feishuVerificationToken: process.env[`${prefix}FEISHU_VERIFICATION_TOKEN`],
    feishuEncryptKey: process.env[`${prefix}FEISHU_ENCRYPT_KEY`],
    feishuDomain:
      process.env[`${prefix}FEISHU_DOMAIN`] ?? "https://open.feishu.cn",
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const bindings: BindingConfig[] = [];
  for (let i = 0; i < 16; i++) {
    const b = parseBindingFromEnv(i);
    if (b) bindings.push(b);
  }

  const pilot = {
    bindingId: "pilot-jiang-sicheng",
    grokBotId: "3d97dad9-8a42-4cce-8c47-45d2bb72906d",
    feishuAppId: env.PILOT_FEISHU_APP_ID ?? "pilot-feishu-app-placeholder",
    feishuDomain: "https://open.feishu.cn",
  } satisfies BindingConfig;

  if (bindings.length === 0) {
    bindings.push({
      ...pilot,
      grokWebhookUrl: env.PILOT_GROK_WEBHOOK_URL,
      grokWebhookBearer: env.PILOT_GROK_WEBHOOK_BEARER,
      feishuAppSecret: env.PILOT_FEISHU_APP_SECRET,
      feishuVerificationToken: env.PILOT_FEISHU_VERIFICATION_TOKEN,
      feishuEncryptKey: env.PILOT_FEISHU_ENCRYPT_KEY,
    });
  }

  const raw = {
    relayDryRun: boolFromEnv(env.RELAY_DRY_RUN, true),
    httpPort: Number(env.RELAY_HTTP_PORT ?? "8780"),
    mcpHttpBearer: env.RELAY_MCP_HTTP_BEARER,
    mcpMode: (env.RELAY_MCP_MODE ?? "both") as "stdio" | "http" | "both",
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