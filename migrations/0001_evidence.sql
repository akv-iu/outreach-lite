-- Phase 1: email evidence. Adds columns only; existing rows keep their values.
-- Apply once to the live database: npx wrangler d1 execute outreach-lite --remote --file migrations/0001_evidence.sql
ALTER TABLE patterns ADD COLUMN matched INTEGER;
ALTER TABLE patterns ADD COLUMN sample INTEGER;
ALTER TABLE patterns ADD COLUMN sources TEXT NOT NULL DEFAULT '';
ALTER TABLE patterns ADD COLUMN conflicts TEXT NOT NULL DEFAULT '';
ALTER TABLE patterns ADD COLUMN check_pattern TEXT NOT NULL DEFAULT '';
ALTER TABLE patterns ADD COLUMN check_email TEXT NOT NULL DEFAULT '';
ALTER TABLE patterns ADD COLUMN check_result TEXT NOT NULL DEFAULT '';
ALTER TABLE patterns ADD COLUMN checked_at TEXT;
ALTER TABLE patterns ADD COLUMN flag TEXT NOT NULL DEFAULT '';
ALTER TABLE contacts ADD COLUMN email_source TEXT NOT NULL DEFAULT '';
