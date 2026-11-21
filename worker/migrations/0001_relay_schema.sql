-- D1 schema aligned with canonical SqliteRelayStore (VM parity worktree).

CREATE TABLE IF NOT EXISTS capabilities (
  capability_token TEXT PRIMARY KEY,
  correlation_id TEXT,
  binding_id TEXT NOT NULL,
  feishu_app_id TEXT NOT NULL,
  grok_bot_id TEXT,
  chat_id TEXT NOT NULL,
  chat_kind TEXT NOT NULL,
  message_id TEXT NOT NULL,
  root_id TEXT,
  parent_id TEXT,
  sender_open_id TEXT NOT NULL,
  tenant_key TEXT,
  user_text TEXT NOT NULL,
  mentioned_bot INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  reply_completed INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_capabilities_expires ON capabilities(expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_capabilities_correlation ON capabilities(correlation_id);

CREATE TABLE IF NOT EXISTS inbound_dedup (
  dedup_key TEXT PRIMARY KEY,
  expires_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dispatch_records (
  idempotency_key TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  http_status INTEGER,
  at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbound_records (
  idempotency_key TEXT PRIMARY KEY,
  capability_token TEXT NOT NULL,
  status TEXT NOT NULL,
  at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_turns (
  scope_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  turn_line TEXT NOT NULL,
  PRIMARY KEY (scope_key, seq)
);