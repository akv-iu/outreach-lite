CREATE TABLE IF NOT EXISTS jobs(
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL, company TEXT NOT NULL, url TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '', page_text TEXT NOT NULL DEFAULT '',
  domain TEXT NOT NULL DEFAULT '', size_mode TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'researching', session_url TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
  research_at TEXT NOT NULL DEFAULT '', progress TEXT NOT NULL DEFAULT '', progress_at TEXT NOT NULL DEFAULT '',
  fit INTEGER, fit_notes TEXT NOT NULL DEFAULT '', hunter TEXT NOT NULL DEFAULT '', lead_id INTEGER,
  recruiter_subject TEXT NOT NULL DEFAULT '', recruiter_body TEXT NOT NULL DEFAULT '',
  engineer_subject TEXT NOT NULL DEFAULT '', engineer_body TEXT NOT NULL DEFAULT '',
  recruiter_followup TEXT NOT NULL DEFAULT '', engineer_followup TEXT NOT NULL DEFAULT '', value_followup TEXT NOT NULL DEFAULT '',
  recruiter_linkedin TEXT NOT NULL DEFAULT '', engineer_linkedin TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS contacts(
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, employer TEXT NOT NULL,
  source TEXT NOT NULL, reason TEXT NOT NULL, location TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '', email_origin TEXT NOT NULL DEFAULT '', email_source TEXT NOT NULL DEFAULT '',
  role_type TEXT NOT NULL DEFAULT '', rank INTEGER, rank_why TEXT NOT NULL DEFAULT '', -- why this person and how close (0-100)
  employment TEXT NOT NULL DEFAULT '', evidence_url TEXT NOT NULL DEFAULT '', evidence_date TEXT NOT NULL DEFAULT '', -- proof they work there now
  hook TEXT NOT NULL DEFAULT '', hook_url TEXT NOT NULL DEFAULT '', -- personal first line and its page
  reply_type TEXT NOT NULL DEFAULT '', -- positive, negative, referral, meeting, interview, unsubscribe (set by you)
  pattern TEXT NOT NULL DEFAULT '', -- the format a built address came from
  status TEXT NOT NULL DEFAULT 'New',
  gmail_message_id TEXT, gmail_thread_id TEXT,
  sent_at TEXT, followup_at TEXT, followed_up_at TEXT, checked_at TEXT, followup_step INTEGER NOT NULL DEFAULT 0,
  linkedin TEXT NOT NULL DEFAULT '', linkedin_at TEXT,
  send_error TEXT NOT NULL DEFAULT '',
  UNIQUE(job_id, source)
);
CREATE INDEX IF NOT EXISTS contacts_email ON contacts(email);
CREATE INDEX IF NOT EXISTS contacts_status ON contacts(status);
CREATE INDEX IF NOT EXISTS contacts_domain ON contacts(lower(substr(email, instr(email,'@')+1))); -- the email's domain, as worker.js writes it
CREATE TABLE IF NOT EXISTS patterns(
  domain TEXT PRIMARY KEY, pattern TEXT NOT NULL, evidence TEXT NOT NULL DEFAULT '', approved_at TEXT,
  matched INTEGER, sample INTEGER, sources TEXT NOT NULL DEFAULT '', conflicts TEXT NOT NULL DEFAULT '', -- research's own count of real addresses
  check_pattern TEXT NOT NULL DEFAULT '', check_email TEXT NOT NULL DEFAULT '', check_result TEXT NOT NULL DEFAULT '', checked_at TEXT, -- the one Hunter check per format
  flag TEXT NOT NULL DEFAULT '' -- why the format was un-accepted (bounces)
);
CREATE TABLE IF NOT EXISTS profile(
  id INTEGER PRIMARY KEY CHECK(id = 1),
  github_url TEXT NOT NULL DEFAULT '', linkedin_url TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
  signature_name TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '', resume_name TEXT NOT NULL DEFAULT '', resume_b64 TEXT NOT NULL DEFAULT '',
  hunter_key TEXT NOT NULL DEFAULT '', work_auth TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS hunter_cache(
  key TEXT PRIMARY KEY, body TEXT NOT NULL, fetched_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth(
  id INTEGER PRIMARY KEY CHECK(id = 1),
  email TEXT NOT NULL, refresh_token TEXT NOT NULL, access_token TEXT NOT NULL DEFAULT '', expires_at INTEGER NOT NULL DEFAULT 0,
  history_id TEXT NOT NULL DEFAULT '', tick_error TEXT NOT NULL DEFAULT '',
  review_url TEXT NOT NULL DEFAULT '', review_at TEXT NOT NULL DEFAULT '', tick_lock TEXT NOT NULL DEFAULT '',
  review_summary TEXT NOT NULL DEFAULT '', fixes_pr_url TEXT NOT NULL DEFAULT '', scopes TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS domains(
  domain TEXT PRIMARY KEY, provider TEXT NOT NULL DEFAULT '', resumed_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS suggestions(
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', action TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS leads(
  id INTEGER PRIMARY KEY, domain TEXT NOT NULL UNIQUE, company TEXT NOT NULL, why TEXT NOT NULL, source_url TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '', fit INTEGER NOT NULL DEFAULT 0, fit_notes TEXT NOT NULL DEFAULT '', roles TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open', job_id INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS people(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, company TEXT NOT NULL, kind TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '', linkedin_url TEXT NOT NULL UNIQUE, reason TEXT NOT NULL, signals TEXT NOT NULL DEFAULT '',
  activity TEXT NOT NULL DEFAULT '', note TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS posts(
  id INTEGER PRIMARY KEY, week TEXT NOT NULL, idea TEXT NOT NULL, why TEXT NOT NULL DEFAULT '', evidence TEXT NOT NULL DEFAULT '',
  audience TEXT NOT NULL DEFAULT '', draft TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '', media TEXT NOT NULL DEFAULT '',
  hashtags TEXT NOT NULL DEFAULT '', mentions TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'draft', created_at TEXT NOT NULL
);
-- Keys from personKeys (li:<profile>, email:<address>, or name:<name>|<company>): never queued, on any job or in People.
CREATE TABLE IF NOT EXISTS do_not_contact(key TEXT PRIMARY KEY, reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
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
CREATE TABLE IF NOT EXISTS template_versions( -- the templates as they were before each save
  id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL, fields TEXT NOT NULL, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs( -- every routine start, so usage and failures show in Stats
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, at TEXT NOT NULL, ok INTEGER NOT NULL, error TEXT NOT NULL DEFAULT ''
);
