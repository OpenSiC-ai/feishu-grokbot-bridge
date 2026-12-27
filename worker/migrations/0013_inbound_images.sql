-- Inbound chat image refs for one wake. JSON array of {messageId, imageKey, source}.
-- Never dispatched to Grok and never returned by MCP. The bot asks by 1-based image_index.
-- This file is only the schema change. Do not apply it to production from this change.
-- At cutover, run the statement through the Cloudflare D1 HTTP query API
-- (POST /accounts/{account_id}/d1/database/{database_id}/query).
-- One statement per request. Do not drop older tables.

ALTER TABLE capabilities ADD COLUMN inbound_images TEXT;
