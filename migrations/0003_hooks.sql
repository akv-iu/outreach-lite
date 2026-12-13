-- Phase 4: a personal first line for the people who matter most, and the page it comes from. Adds only.
-- Apply once to the live database: npx wrangler d1 execute outreach-lite --remote --file migrations/0003_hooks.sql
ALTER TABLE contacts ADD COLUMN hook TEXT NOT NULL DEFAULT '';
ALTER TABLE contacts ADD COLUMN hook_url TEXT NOT NULL DEFAULT '';
