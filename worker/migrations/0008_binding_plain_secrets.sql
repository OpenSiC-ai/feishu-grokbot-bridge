-- Plaintext connection secrets on binding_settings.
-- Does not change 0006 or 0007. binding_secret_ciphertext stays unused and empty.
-- These columns hold secret values. Do not log them. Do not put real values in git.
-- Schema only. Do not apply this file to production from this change.
-- At cutover, run each ALTER on its own through the Cloudflare D1 HTTP query API
-- (POST /accounts/{account_id}/d1/database/{database_id}/query), the same pattern
-- as 0005, 0006, and 0007. One statement per request. Do not drop the older tables.

ALTER TABLE binding_settings ADD COLUMN app_secret TEXT;
ALTER TABLE binding_settings ADD COLUMN encrypt_key TEXT;
ALTER TABLE binding_settings ADD COLUMN verification_token TEXT;
ALTER TABLE binding_settings ADD COLUMN grok_webhook_url TEXT;
ALTER TABLE binding_settings ADD COLUMN grok_webhook_bearer TEXT;
