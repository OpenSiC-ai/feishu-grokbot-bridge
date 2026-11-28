-- Per-binding MCP bearer on binding_settings.
-- The shared Worker secret RELAY_MCP_HTTP_BEARER remains the credential for
-- pilot-jiang-sicheng only. Do not copy that value into this column.
-- This column holds a secret. Do not log it. Do not put real values in git.
-- It is not a Worker secret. Do not add one for a second binding.
-- Schema only. Do not apply this file to production from this change.
-- At cutover, run each statement on its own through the Cloudflare D1 HTTP query API
-- (POST /accounts/{account_id}/d1/database/{database_id}/query).
-- One statement per request. Do not drop older tables.

ALTER TABLE binding_settings ADD COLUMN mcp_http_bearer TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_binding_settings_mcp_bearer ON binding_settings(mcp_http_bearer);
