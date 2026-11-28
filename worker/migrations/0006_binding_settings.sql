-- Per-binding settings. Relationship and non-sensitive config only.
-- *_env columns store Worker secret names, never secret values.
-- group_response is reserved and is not read by ingress in this version.
-- Schema only. Do not apply this file to production from this change.

CREATE TABLE IF NOT EXISTS binding_settings (
  binding_id TEXT PRIMARY KEY,
  grok_bot_id TEXT,
  feishu_app_id TEXT NOT NULL,
  feishu_domain TEXT NOT NULL,
  bot_open_id TEXT,
  app_secret_env TEXT,
  encrypt_key_env TEXT,
  verification_token_env TEXT,
  grok_webhook_url_env TEXT,
  grok_webhook_bearer_env TEXT,
  group_response TEXT NOT NULL DEFAULT 'mention' CHECK (group_response IN ('mention', 'all')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_binding_settings_app ON binding_settings(feishu_app_id);
