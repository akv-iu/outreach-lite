-- Phase 3: emerging opportunities. Adds a table only.
-- Apply once to the live database: npx wrangler d1 execute outreach-lite --remote --file migrations/0004_opportunities.sql
CREATE TABLE IF NOT EXISTS opportunities( -- openings without a posting yet: programs, cohorts, new teams
  id INTEGER PRIMARY KEY,
  company TEXT NOT NULL DEFAULT '', domain TEXT NOT NULL DEFAULT '', initiative TEXT NOT NULL DEFAULT '', initiative_key TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'insufficient', summary TEXT NOT NULL DEFAULT '',
  confirmed TEXT NOT NULL DEFAULT '[]', inferred TEXT NOT NULL DEFAULT '[]', unknown TEXT NOT NULL DEFAULT '[]', -- JSON lists
  evidence TEXT NOT NULL DEFAULT '[]', roles TEXT NOT NULL DEFAULT '[]', -- evidence: [{url,date,claim}]
  recurrence TEXT NOT NULL DEFAULT '', next_intake TEXT NOT NULL DEFAULT '', apply_url TEXT NOT NULL DEFAULT '',
  fit INTEGER, fit_notes TEXT NOT NULL DEFAULT '', eligibility TEXT NOT NULL DEFAULT '', next_action TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'new', -- yours: new, interesting, contacted, monitoring, dismissed, applied
  request TEXT NOT NULL DEFAULT '', -- what you asked to investigate: an unverified tip
  run TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '', session_url TEXT NOT NULL DEFAULT '', -- run: investigating, done, failed
  job_id INTEGER, last_checked TEXT, recheck_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
