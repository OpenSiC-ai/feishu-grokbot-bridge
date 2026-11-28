/** Worker secret that unwraps every binding_secret_ciphertext row. Not a per-bot secret. */
export const BINDING_SECRETS_MASTER_ENV = "RELAY_BINDING_SECRETS_KEY";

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
  /** Optional leftover. Ignored for gating; the four operational switches control traffic. */
  RELAY_LIVE_UNTIL_MS?: string;
  /**
   * Optional. When set and valid, replaces the single PILOT_* binding.
   * Invalid JSON yields no bindings and does not fall through to D1 rows.
   * Rows in D1 binding_settings are appended and cannot replace an id or app id already loaded.
   */
  RELAY_BINDINGS_JSON?: string;
  /**
   * Master key for binding_secret_ciphertext. Base64 of 32 bytes.
   * One Worker secret for every stored binding. Not a per-bot secret.
   * Unset is safe: the PILOT_* binding is unchanged, and a stored row with no
   * ciphertext still uses its *_env names.
   */
  RELAY_BINDING_SECRETS_KEY?: string;
}