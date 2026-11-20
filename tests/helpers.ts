import { loadConfig, type RelayConfig } from "../src/config.js";

export function loadTestConfig(overrides: Record<string, string> = {}): RelayConfig {
  const env: NodeJS.ProcessEnv = {
    PILOT_FEISHU_VERIFICATION_TOKEN: "test-verification-token",
    PILOT_FEISHU_BOT_OPEN_ID: "ou_pilot_bot_open_id",
    RELAY_MCP_HTTP_BEARER: "test-mcp-bearer-secret-32chars",
    ...overrides,
  };
  return loadConfig({ env, testMode: true });
}