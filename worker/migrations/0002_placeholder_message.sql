-- Ack reply created before the Grok routine finishes. Existing databases add the columns;
-- fresh installs that already include them in 0001 are not used. This file is the upgrade.

ALTER TABLE capabilities ADD COLUMN placeholder_message_id TEXT;
ALTER TABLE capabilities ADD COLUMN placeholder_state TEXT NOT NULL DEFAULT 'none';
