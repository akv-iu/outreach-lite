-- Phase 2: why each person, how close, proof they work there now; and a do-not-contact list. Adds only.
-- Apply once to the live database: npx wrangler d1 execute outreach-lite --remote --file migrations/0002_people.sql
ALTER TABLE contacts ADD COLUMN role_type TEXT NOT NULL DEFAULT '';
ALTER TABLE contacts ADD COLUMN rank INTEGER;
ALTER TABLE contacts ADD COLUMN rank_why TEXT NOT NULL DEFAULT '';
ALTER TABLE contacts ADD COLUMN employment TEXT NOT NULL DEFAULT '';
ALTER TABLE contacts ADD COLUMN evidence_url TEXT NOT NULL DEFAULT '';
ALTER TABLE contacts ADD COLUMN evidence_date TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS do_not_contact(key TEXT PRIMARY KEY, reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
