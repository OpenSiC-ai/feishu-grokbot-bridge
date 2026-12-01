-- Owner of one binding, keyed only by binding_id.
-- PILOT_* bindings are not rows in binding_settings. This table can still hold their owner.
-- owner_open_id comes from the Feishu message event (sender open_id). It is not a user_id.
-- Do not log this value. Do not put real Feishu user ids in git.
-- Not a Worker secret and not a new Worker binding.
-- Schema only. Do not apply this file to production from this change.
-- At cutover, run this single statement through the Cloudflare D1 HTTP query API
-- (POST /accounts/{account_id}/d1/database/{database_id}/query).
-- One statement per request. Do not drop older tables.

CREATE TABLE IF NOT EXISTS binding_owner (
  binding_id TEXT PRIMARY KEY,
  owner_open_id TEXT NOT NULL,
  bound_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
