-- Work authorization as its own Profile field, read by every research run.
-- Apply once to the live database: npx wrangler d1 execute outreach-lite --remote --file migrations/0007_work_auth.sql
ALTER TABLE profile ADD COLUMN work_auth TEXT NOT NULL DEFAULT '';
