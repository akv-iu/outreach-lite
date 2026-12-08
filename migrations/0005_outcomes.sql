-- Phase 5: outcomes and learning. Adds columns and tables only.
-- Apply once to the live database: npx wrangler d1 execute outreach-lite --remote --file migrations/0005_outcomes.sql
ALTER TABLE contacts ADD COLUMN reply_type TEXT NOT NULL DEFAULT '';
ALTER TABLE contacts ADD COLUMN pattern TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS template_versions( -- the templates as they were before each save
  id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL, fields TEXT NOT NULL, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs( -- every routine start, so usage and failures show in Stats
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, at TEXT NOT NULL, ok INTEGER NOT NULL, error TEXT NOT NULL DEFAULT ''
);
