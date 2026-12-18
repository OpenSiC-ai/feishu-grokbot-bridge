-- Hourly task-list patrol snapshots. One row per (binding_id, task_guid).
-- A marker row (presence = 'marker') records that this bot has already baselined a list,
-- including a list that had no open tasks. Rows are updated in place. This file does not DELETE.
-- Schema only. Do not apply this file to production from this change.
-- At cutover, run each statement through the Cloudflare D1 HTTP query API
-- (POST /accounts/{account_id}/d1/database/{database_id}/query).
-- One statement per request. Do not drop older tables.

CREATE TABLE IF NOT EXISTS tasklist_patrol_snapshot (
  binding_id TEXT NOT NULL,
  task_guid TEXT NOT NULL,
  tasklist_guid TEXT NOT NULL,
  tasklist_name TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT '',
  completed_at TEXT NOT NULL DEFAULT '0',
  due_timestamp TEXT NOT NULL DEFAULT '',
  latest_comment_id TEXT NOT NULL DEFAULT '',
  attachment_count INTEGER NOT NULL DEFAULT 0,
  fingerprint TEXT NOT NULL DEFAULT '',
  last_notified_at INTEGER,
  seen_at_ms INTEGER NOT NULL,
  presence TEXT NOT NULL DEFAULT 'listed' CHECK (presence IN ('listed', 'completed', 'removed', 'marker')),
  PRIMARY KEY (binding_id, task_guid)
);

CREATE INDEX IF NOT EXISTS idx_tasklist_patrol_list
  ON tasklist_patrol_snapshot (binding_id, tasklist_guid);
