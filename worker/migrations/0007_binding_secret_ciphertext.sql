-- Per-binding connection secrets, ciphertext only.
-- One Worker secret, RELAY_BINDING_SECRETS_KEY, unwraps every row.
-- This table stores an opaque v1 token. It does not store plaintext
-- app secrets, encrypt keys, verification tokens, webhook URLs, or bearers.
-- Schema only. Do not apply this file to production from this change.
-- At cutover, run this single statement with the Cloudflare D1 HTTP query API
-- (POST /accounts/{account_id}/d1/database/{database_id}/query), the same
-- pattern as 0005_status_notice.sql and 0006_binding_settings.sql.
-- Apply 0006 first when that table is not already present. This statement
-- does not insert a binding and does not change observability, logpush, or cron.

CREATE TABLE IF NOT EXISTS binding_secret_ciphertext (
  binding_id TEXT PRIMARY KEY,
  ciphertext TEXT NOT NULL CHECK (
    ciphertext LIKE 'v1.%'
    AND length(ciphertext) >= 40
    AND length(ciphertext) <= 32768
  ),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
