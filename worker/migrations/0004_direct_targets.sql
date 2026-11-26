-- Known p2p/group sessions and direct-send idempotency / rate-limit tables.
-- This file is only the schema change. Do not apply it to production from this change.

CREATE TABLE IF NOT EXISTS known_direct_targets (
  binding_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  receive_id TEXT NOT NULL,
  receive_id_type TEXT NOT NULL,
  display_name TEXT,
  chat_id TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (binding_id, kind, receive_id)
);

CREATE INDEX IF NOT EXISTS idx_known_direct_targets_binding ON known_direct_targets(binding_id);

CREATE TABLE IF NOT EXISTS direct_outbound_records (
  idempotency_key TEXT PRIMARY KEY,
  binding_id TEXT NOT NULL,
  status TEXT NOT NULL,
  at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS direct_send_hours (
  binding_id TEXT NOT NULL,
  hour_bucket INTEGER NOT NULL,
  send_count INTEGER NOT NULL,
  PRIMARY KEY (binding_id, hour_bucket)
);

CREATE TABLE IF NOT EXISTS direct_send_beats (
  binding_id TEXT NOT NULL,
  receive_key TEXT NOT NULL,
  at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_direct_send_beats ON direct_send_beats(binding_id, receive_key, at_ms);
