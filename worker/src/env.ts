export interface Env {
  RELAY_DB: D1Database;
  RELAY_MCP_HTTP_BEARER: string;
  RELAY_DRY_RUN?: string;
  RELAY_GROK_DISPATCH_LIVE?: string;
  RELAY_FEISHU_EGRESS_LIVE?: string;
  ENABLE_PILOT_SYNTHETIC_INGRESS?: string;
  RELAY_CAPABILITY_TTL_MS?: string;
  RELAY_DEDUP_TTL_MS?: string;
  PILOT_BINDING_ID?: string;
  PILOT_GROK_BOT_ID?: string;
  PILOT_FEISHU_APP_ID?: string;
  PILOT_FEISHU_DOMAIN?: string;
  PILOT_GROK_WEBHOOK_URL?: string;
  PILOT_GROK_WEBHOOK_BEARER?: string;
  PILOT_FEISHU_APP_SECRET?: string;
  /** Event subscription Encrypt Key. Worker secret only. */
  PILOT_FEISHU_ENCRYPT_KEY?: string;
  /** Event subscription Verification Token. Worker secret only. */
  PILOT_FEISHU_VERIFICATION_TOKEN?: string;
  /** Bot open_id used for group @ filtering. Var or secret; not an encrypt key. */
  PILOT_FEISHU_BOT_OPEN_ID?: string;
  /** Optional. Real dispatch and Feishu egress stay closed unless this is a future 13-digit epoch ms. */
  RELAY_LIVE_UNTIL_MS?: string;
  /** Optional. When set, replaces the single PILOT_* binding. Invalid JSON yields no bindings. */
  RELAY_BINDINGS_JSON?: string;
}