-- One in-flight owner verification code per binding.
-- The relay generates and checks the code. Do not log it. Do not put real codes in git.
-- Not a Worker secret and not a new Worker binding.
-- Schema only. Do not apply this file to production from this change.
-- At cutover, run this single statement through the Cloudflare D1 HTTP query API
-- (POST /accounts/{account_id}/d1/database/{database_id}/query).
-- One statement per request. Do not drop older tables.

CREATE TABLE IF NOT EXISTS binding_owner_challenge (
  binding_id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'consumed', 'locked'))
);
