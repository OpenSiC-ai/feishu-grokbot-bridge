-- Receipt reaction (Status_PrivateMessage) on the inbound Feishu message.
-- This file is only the schema change. Do not apply it to production from this change.

ALTER TABLE capabilities ADD COLUMN reaction_id TEXT;
ALTER TABLE capabilities ADD COLUMN reaction_message_id TEXT;
ALTER TABLE capabilities ADD COLUMN reaction_state TEXT NOT NULL DEFAULT 'none';
ALTER TABLE capabilities ADD COLUMN reaction_error TEXT;
