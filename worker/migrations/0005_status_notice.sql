-- Status quote-replies for a slow or missed wake.
-- Schema only. Do not apply this file to production from this change.

ALTER TABLE capabilities ADD COLUMN turn_outcome TEXT NOT NULL DEFAULT 'open';
ALTER TABLE capabilities ADD COLUMN status_notice TEXT NOT NULL DEFAULT 'none';
ALTER TABLE capabilities ADD COLUMN notice_claim_ms INTEGER;

CREATE INDEX IF NOT EXISTS idx_capabilities_status_notice ON capabilities(status_notice, created_at_ms);
