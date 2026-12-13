# Plan: Research, evidence and opportunity upgrade

**Request:** Turn Outreach Lite from "find a posting, email 30 people" into "find opportunities, prove the evidence, reach the right few people, and protect the sender". The goal is to measure interviews and good conversations per 100 people contacted, not volume. The six phases come from the pasted spec.

**Baseline check (2026-12-08):**
- Nothing has changed since the audit. The latest commit is still `0af2dc3`.
- PR #3 is still collecting notes. Notes 1, 3 and 4 overlap Phase 1 (weak formats, formats with no counts, a paused domain keeping its queue). Note 2 (engineer emails get no replies) is a template question, not a bug.
- Every audit finding still stands.
- One new finding: [research/INSTRUCTIONS.md:87](research/INSTRUCTIONS.md#L87) says an accept-all server means "a wrong address never bounces". That is false. Accept-all servers often accept the message and bounce it later, so the line needs to be reworded.

**Shape of the work:**
- All work goes on one branch, `feature/research-upgrade`, with one commit per phase (one or more if needed).
- Nothing is deployed and no Hunter credits are spent.
- Prompts are edited in the repo only. The routine reads them from main, so prompt changes take effect only when you merge.

**How this stays simple:**
- **No new cron and no new routine.** Investigations reuse the same routine trigger with a new first word (`opp_id=`), the same way `job_id=`, `leads` and `people` work today.
- **The address class is computed, not stored.** One function in `src/lib.js` derives it from origin, verification, format strength, accept-all and bounce history. That means seven labels with nothing to keep in sync.
- **Emerging opportunities reuse the job pipeline for people and drafts.** An opportunity that gets investigated gets a linked job row. That row's contacts, templates, LinkedIn notes, queue and follow-ups already work. Only the evidence lives in the new `opportunities` table.
- **Live database changes use wrangler's built-in D1 migrations** (a `migrations/` folder with ADD COLUMN and CREATE TABLE only). No hand-run ALTERs. `schema.sql` stays the full schema for fresh installs, and a test checks the two agree.

## Decisions (answered 2026-12-08)

1. **Hunter:** no per-person Verify or Find. Instead, one check per new format (half a credit) on the first address it builds. Skipped when the company accepts all mail or there is no key.
2. **Sending limits:** none added. No daily cap, no global bounce stop. The existing per-company pause after 2 bounces stays.
3. **Weak or unsure built addresses:** still built, left out of Select all, sendable when ticked by hand. The server enforces it.
4. **Pause:** a paused company's queued people go back to New, and its format must be accepted again. Resume restarts nobody.
5. **PR #3:** notes 1, 3 and 4 are covered by Phase 1. Not edited without a yes.
6. **Order:** 1 → 2 → 4 → 3 → 5 → 6, review after each phase.

## Cost estimate

| | Today | After |
|---|---|---|
| Scheduled routine runs | leads, people and review daily; weekly and posts on Sunday; about 5 lead-job researches a day | **No new scheduled runs.** The leads run gets longer: emerging-signal searches plus at most 3 opportunity rechecks a day. |
| On-demand runs | job research, retries, people and posts runs | **+1 per "Investigate"** you click. The run also finds people and drafts outreach, so there is no second run. |
| Hunter | 1 credit per company search (lead jobs wait for your click), cached 30 days | Same. **Plus**, only on your click, within budget: Verify costs 0.5 credit, charged only for a valid, invalid or accept-all answer; Find costs 1 credit, only when it finds an address. Any address checked in the last 30 days is never checked again. |
| Unverified | routine run caps and cost; Workers plan | still unverified, unchanged |

---

## Phase 1: Email evidence and sender protection
**Goal:** No address goes out without inspectable evidence, and the sender stops itself before bounces pile up.
**Why:** 58 of 225 built addresses bounced, against 2 of 104 Hunter-found ones.
**Done when:** the fixture tests below pass, and replaying the live data shapes from the audit (Virtusa, quo.com) would have blocked those sends.

### 1.1 Migrations and evidence fields
- **Where:**
  - new `migrations/0001_evidence.sql`
  - `schema.sql`
  - new `test/migrations.test.js`
- **Adds:**
  - `patterns`:
    - `matched`, `sample` (integers)
    - `conflicts` (text)
    - `sources` (JSON list of url + date)
    - `mail_domain`
    - `reassess` (0/1)
  - `contacts`:
    - `email_source` (URL of a published address)
    - `verify` ('' / valid / invalid / accept_all / unknown) and `verified_at`
    - `claimed_at`
    - `bounce_type` ('' / hard / soft / unknown)
  - `profile`:
    - `daily_cap`
    - `hunter_budget`
    - `work_auth`
  - new tables:
    - `hunter_log` (when, kind, target, credits, cached)
    - `sending` (one row: paused_at, reason)
- **Checks:**
  - Loading the old schema with sample rows, then applying the migration, keeps every row and fills the defaults.
  - A fresh `schema.sql` produces the same columns as old schema plus migrations.
- **Watch out:** additions only, never rename or drop. Live rows keep working with the defaults.

### 1.2 Research prompt: mail domain, published addresses, counts
- **Where:**
  - [research/INSTRUCTIONS.md](research/INSTRUCTIONS.md) §4
  - `validateResults` in [src/lib.js](src/lib.js)
- **Change:**
  - Find the website domain and the mail domain separately, and explain any mismatch.
  - For each person, look for a published address before relying on a format (team pages, blogs, press releases, talk bios, contact pages).
  - Check format directories (LeadIQ, Prospeo, RocketReach) only where they load.
  - Return the format as pattern, matched, sample, sources and conflicts. A percentage from a directory is never "verified".
  - A format with no count, or fewer than 8 of 10 matching, goes back as `null` (PR #3 notes 1 and 3).
  - Reword the accept-all line.
- **Checks:** `validateResults` rejects:
  - a pattern without `matched` and `sample`
  - `matched` greater than `sample`
  - a published email without `email_source`
- **Watch out:** the routine's network policy may block those directory sites. The prompt says "where they load" and moves on. No workarounds.

### 1.3 Address class and name safeguards
- **Where:** [src/lib.js](src/lib.js)
- **Produces:**
  - `addressClass(contact, pattern, domainHistory)` returns one of:
    - `published` | `hunter` | `verified` | `strong` | `weak` | `unknown` | `invalid`
  - `nameIsUncertain(name)` returns true or false.
- **Rules:**
  - **invalid:** the address bounced anywhere before, or Verify said invalid.
  - **verified:** Verify said valid. Nothing else earns this label.
  - **strong:**
    - built from an approved format with at least 8 of 10 matching
    - no conflicts
    - the domain is not accept-all
    - no more than 1 bounce on this domain's built addresses
    - the name is certain
  - **weak:** any other built address.
  - **unknown:** accept-all with no other evidence.
  - **uncertain name:** hyphenated or multi-part surname, nickname in quotes or brackets, or a single name.
- **Checks:** one test per class, covering:
  - accept-all plus a built address gives `unknown`, not `strong`
  - a former bounce beats a valid verification
  - "Mary-Jane O'Neil" and "Bo" are uncertain

### 1.4 Hunter: optional Verify and Find, budget, log
- **Where:** [src/worker.js](src/worker.js): new `POST /api/contacts/:id/verify`, new `POST /api/contacts/:id/find`, and `hunterSearch`.
- **Change:**
  - Both routes run only on your click.
  - Verify is refused:
    - on accept-all domains (the answer is known and still costs a credit)
    - when the address was checked in the last 30 days
  - Spend this month (from `hunter_log`) plus the cost of this call over `hunter_budget` returns 402 "over budget". The UI then asks, and re-sends with `confirm: true`.
  - Every call, cache hits included, writes a log row.
  - The domain search stores `accept_all` from the answer it already gets. It is ignored today.
- **Checks** (Hunter is faked with a stubbed fetch):
  - over budget returns 402 and makes no request
  - a check in the last 30 days returns the saved result with no request
  - an accept-all domain is refused
  - a cache hit logs 0 credits
- **Watch out:** the key stays on the server. The routine still never calls Verify or Find.

### 1.5 Sender protection
- **Where:** [src/worker.js](src/worker.js): `/api/jobs/:id/queue`, `sendNext`, `tick`, `scanInbox`, and `fillEmails`. Also `gmailMessageMeta` in [src/google.js](src/google.js).
- **Change:**
  - **Queue:**
    - refuses `invalid`
    - a `weak` or `unknown` address only queues when its id is also in `checked_ids` (Decision 3)
  - **Global stop:** `sendNext` sends nothing when the stop is on, or when today's sends reach `daily_cap`.
    - The stop turns on automatically at 8% known bounces over the last 50 sends (minimum 20).
    - A banner and a Resume button turn it off.
  - **Paused domain:** when a domain pauses, its queued people go back to New with "Stopped: domain paused" (PR #3 note 4).
    - The format gets `reassess=1`, and `fillEmails` builds nothing from it until you approve again.
    - Resume never re-queues anyone.
  - **Stale claims:** a `Sending` row older than 15 minutes gets "May have been sent; check Gmail Sent". The job page shows "It was sent / It wasn't sent" buttons, which use the existing contact status route.
    - Never re-sent automatically. Contact 26 gets this.
  - **Bounce types:** read the Subject header too, which the metadata scope allows:
    - "Failure" or "Undeliverable" → hard
    - "Delay" or "delayed" → soft (stays Sent, not counted)
    - anything else from mailer-daemon → unknown (counted as a bounce)
  - **History:** two or more bounces on a domain's built addresses make new built addresses there `weak`.
- **Checks:**
  - Select All with weak ids queues 0 of them; with `checked_ids` it queues them.
  - The 21st send of the day is held.
  - 3 bounces in 30 sends turn the global stop on; 1 in 30 doesn't.
  - Pausing quo.com-style data leaves 0 queued.
  - Resume leaves them New.
  - Delay notices don't bounce the contact.
  - A stale `Sending` row is never sent twice.
- **Watch out:** "no bounce seen" is never shown as "delivered". The Stats label changes to match.

### 1.6 UI for Phase 1
- **Where:** [public/app.js](public/app.js) and [public/style.css](public/style.css).
- **Change:**
  - an address-class chip with its evidence on hover (source link, match count, verification date)
  - a "Needs a check" group outside Select all
  - Verify and Find buttons with the credit cost
  - a budget line in Profile
  - daily cap, budget and work authorization fields in Profile
  - the global stop banner
  - the stale-claim buttons
- **Checks:** in the browser on `wrangler dev` with local D1 and seeded fixtures, never production. Weak addresses aren't ticked by Select all, and the banner and budget prompt appear.

## Phase 2: Initiative-first people discovery
**Goal:** Research finds the team and initiative behind the role first, then the few people closest to it, each with employment evidence and a ranking with a reason.
**Done when:** a fixture result with the new fields saves and shows. An old-style result (no new fields) still saves.

### 2.1 Prompt
- **Where:** [research/INSTRUCTIONS.md](research/INSTRUCTIONS.md) §2–3.
- **Change:**
  - Research the owning team, the initiative, the tech, recent announcements and talks first. Use what it finds to frame the next searches.
  - 30 is a maximum, not a target. Stop when good sources run out.
  - Every person needs current-employment evidence (URL and date), or is marked uncertain.
  - Never treat inferred hiring power as confirmed.
  - Never invent LinkedIn activity; an unreachable page confirms nothing.

### 2.2 Contact fields and ranking
- **Where:**
  - `migrations/0002_people.sql`
  - `validateResults` in [src/lib.js](src/lib.js)
  - the results route and the job page
- **Adds on contacts:**
  - `role_type`: founder_exec | decision_maker | program_lead | signal_owner | recruiter | eng_manager | technical_ally | recent_hire
  - `rank` (0–100) and `rank_why`
  - `employment` (confirmed / uncertain), `evidence_url`, `evidence_date`
- **Kept:** `kind` stays recruiter/engineer, so templates and follow-ups don't change. The job page sorts by rank and shows the reason.
- **Checks:**
  - unknown `role_type` → 400
  - `employment=confirmed` without `evidence_url` → 400
  - missing new fields → defaults

### 2.3 One identity across Jobs and People
- **Where:**
  - `personKeys(person)` in [src/lib.js](src/lib.js)
  - the results route, `/api/agent/people`, the queue route
  - a new `do_not_contact` table (key, reason, at) in 0002
  - a "Do not contact" button
- **Keys:**
  - LinkedIn URL without its query string or trailing slash
  - lowercased email
  - name + company (only used when there is no URL or email to disagree with)
- **Change:**
  - A match is saved but marked "already contacted on job N / in People", never deleted.
  - The queue refuses do-not-contact keys.
- **Checks:**
  - the same LinkedIn URL with different casing or query is one person
  - the same name at two different companies is two people
  - do-not-contact blocks queueing
  - historical rows stay

## Phase 4: Personal hooks and message types
**Goal:** The highest-ranked people get an evidence-backed first line inside your existing format, with no extra AI calls.
**Done when:** a contact with a hook gets that line in place of the generic one, and a contact without a hook gets today's email unchanged.

- **Where:**
  - INSTRUCTIONS §5
  - `migrations/0003_hooks.sql` (`contacts.hook`, `hook_url`)
  - `fillTemplate` / `filled` in [src/lib.js](src/lib.js) and the worker
  - an editable hook on the job page
- **Change:**
  - Research writes a hook only for rank 70 and up, and only from real evidence.
  - The template gets an optional `{hook}` line that falls back to the template's own first line.
  - Message types (confirmed job, upcoming program, exploratory, technical networking, recruiting question, past participant) are prompt guidance for the 9 fields that already exist. There are no new template fields.
  - The prompt lists your real strengths and repeats "never invent".
- **Checks:**
  - `{hook}` with an empty hook gives byte-for-byte today's output
  - a filled hook stays under 75 words or fails validation
  - no em dashes
  - your email format tests still pass unchanged

## Phase 3: Emerging opportunities
**Goal:** Opportunities without a posting are found, investigated with evidence, kept past the 7-day window and rechecked on a bounded schedule. You can also submit one by hand.
**Done when:** the Perficient-style fixture passes and the Opportunities view works on local dev. A live run happens only if you approve it.

### 3.1 Storage
- **Where:** `migrations/0004_opportunities.sql` and `validateOpportunity` in [src/lib.js](src/lib.js).
- **Table `opportunities`:**
  - **What it is:**
    - company, domain, initiative, `initiative_key` (normalized)
    - category
    - status: active | upcoming | recurring_unknown | historical | signal | insufficient | closed
  - **Your side:** `state` (new / interesting / contacted / monitoring / dismissed / applied) and `request` (your note)
  - **Findings:**
    - confirmed, inferred and unknown (JSON lists)
    - evidence (url, date, claim)
    - roles, recurrence, next_intake, apply_url
    - fit and fit_notes, eligibility
    - next_action
  - **Run bookkeeping:**
    - `job_id` (the linked job for people and drafts)
    - session_url, last_checked, recheck_at, created_at
  - **Unique on** (domain, initiative_key).
- **Rules the server enforces:**
  - `active` needs an `apply_url`.
  - `upcoming` and `next_intake` need dated evidence that says so.
  - Funding alone can only be `signal`.
  - A recheck can't move `historical` to `active` without a new evidence URL.
- **Checks:** one test per rule, plus: the same initiative with different wording dedupes, and two initiatives at one company stay two rows.

### 3.2 Manual "Investigate"
- **Where:**
  - new `POST /api/opportunities` (company and/or URLs and/or note)
  - `opp_id=N` routing in the routine
  - new `research/OPPORTUNITY.md`
  - new agent routes: `GET` and `POST /api/agent/opportunities/:id`
- **Prompt:**
  - the spec's 13 steps
  - your note is an unverified lead to check, not a fact
  - follow new titles, people and initiatives into later searches
  - "no active application found" is recorded explicitly
- **People and drafts:** the same run creates the linked job's contacts and drafts through the existing results route, with exploratory framing.
  - The job is marked `hunter='later'` and Select all is off for it.
- **Checks:**
  - a submit with only a note is accepted
  - the fixture result saves its facts, evidence and contacts
  - the linked job can't bulk-queue

### 3.3 Discovery and rechecks in the leads run
- **Where:** [research/LEADS.md](research/LEADS.md) and new `GET /api/agent/opportunities/due`.
- **Change:**
  - A new section adds emerging-signal searches: the spec's examples plus variations generated from your profile and today's finds. Not limited to AI or FDE roles.
  - It posts new opportunities, which never become jobs automatically.
  - Due rechecks are capped at 3 per run, ordered by intake date, evidence strength, then your state (interesting first). Dismissed ones are never rechecked.
  - The existing posting rules are untouched.
- **Checks:**
  - `due` returns at most 3, in that order, never dismissed or applied
  - a recheck that finds nothing new only updates `last_checked`

### 3.4 UI
- **Where:** a new Opportunities tab in [public/app.js](public/app.js).
- **Shows:**
  - a list grouped by status
  - an "Investigate something" form
  - a detail view: confirmed / inferred / unknown, dated evidence links, why it matters, next action, a link to its people and drafts on the job page, and state buttons
- **Checks:** browser on local dev with fixtures.

### 3.5 Acceptance fixture
- **Where:** `test/opportunity.test.js`.
- **Input:** a recorded investigation for a "company name + vague cohort tip" case.
- **Asserts:**
  - the program's existence, past roles, leaders and fit land in the right confirmed/inferred/unknown buckets
  - missing intake stays unknown
  - no Perficient-specific code exists
- **Live demonstration:** one routine run, only if you approve it.

## Phase 5: Analytics and learning
**Goal:** The headline metric is interviews plus positive conversations per 100 unique contacts, and research sees past outcomes.

- **Where:**
  - `migrations/0005_outcomes.sql`:
    - `contacts.reply_type` (positive / negative / referral / meeting / interview / unsubscribe)
    - `template_versions` (job_id, fields, at)
    - `runs` (kind, at, ok, error), written by `startRoutine`
  - the Stats route and page
  - `/api/agent/report`
  - new `GET /api/agent/domain-history`
  - INSTRUCTIONS §4
- **Change:**
  - Reply-type buttons on replied contacts. Gmail stays metadata-only.
  - Stats show:
    - sends, unique people, known bounces, replies by type
    - bounce rate by address class, format and domain
    - LinkedIn sent and accepted
    - opportunity outcomes
    - Hunter use from the log
    - routine runs and failures
  - Research reads the domain history before choosing a format.
  - Nothing adjusts itself on fewer than 20 sends.
  - An unsubscribe reply adds the person to do-not-contact.
- **Checks:**
  - the per-100 math on a fixture
  - an unsubscribe blocks queueing
  - saving templates writes a version
  - a failed routine start writes `ok=0`

## Phase 6: Leftovers from the audit
- **Work authorization:** goes to every agent through `/api/agent/profile`, and eligibility uses it.
- **Schedule:** fix the cron comment about Mountain Time (Decision note above).
- **Covered earlier:**
  - LinkedIn activity handling (2.1)
  - mail domain mismatch (1.2)
  - duplicate jobs like Fieldguide (2.3 keys plus the existing same-domain lead check)
- **Checks:** the agent profile includes `work_auth`.

**Not changing:**
- email and LinkedIn wording rules (only the optional hook line)
- the send-one-a-minute tick
- the follow-up schedule and Stop
- Posts and Review prompts beyond the new report fields
- the extension

## Done when (whole branch)
- `npm test` passes: today's 85 tests plus the new ones above.
- Every phase was checked on `wrangler dev` with local D1, never production.
- No deploy, no merge, no Hunter calls and no routine runs without your yes.

## Watch out
- **Prompt changes need main.** The routine reads prompts from main, so Phases 1.2, 2.1, 3.2 and 3.3 do nothing until you merge. Validation is backward compatible, so merging the code first can't break old-style runs.
- **Live database migration.** This happens only when you approve the deploy, using `wrangler d1 migrations apply --remote`. Additions only, so nothing is dropped. The first apply records 0001 to 0005 in D1's migrations table.
- **Bigger research runs.** Longer leads runs could hit routine limits I couldn't verify. Rechecks are capped at 3 for that reason.
- **Blocked directory sites.** LeadIQ, RocketReach and Prospeo may refuse the routine's requests. The prompt treats that as "not available" and moves on.

## Self-check
- **Scope:** all six phases. Spec items reduced to prompt guidance are named (message types, query variation).
- **Coverage:** every audit finding is placed:
  - stale claim (1.5)
  - accept-all (1.3, 1.4)
  - domain mismatch (1.2)
  - pattern counts (1.2)
  - paused queue (1.5)
  - duplicates (2.3)
  - work authorization (6)
  - template versions (5)
  - LinkedIn activity (2.1)
  - routine visibility (5)
  - time zone (6)
- **Rules:** no code in the plan, no new framework, key stays on the server, sending is still approved by you.
- **Tests:** exact counts throughout (21st held, 0 queued, ≤3 due), each able to fail.
- **Risk:** additions only. One hold: the live migration and prompt merge wait on you.
- **Order:** tests first in each task. UI is checked in the browser on local dev.

No code changes until you approve.
