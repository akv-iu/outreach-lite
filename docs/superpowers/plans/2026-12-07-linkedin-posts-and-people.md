# LinkedIn posts and people: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a daily list of up to 15 people to connect with, and 2 post drafts every Sunday, on the dashboard, ready to paste.

**Architecture:** two new routine modes (`people`, `posts`) driven by rules files in `research/`. They post their results to new agent endpoints on the worker, which stores them in two new D1 tables. The dashboard shows them on Today and on a new Posts page. No new cron: the existing 10:00 UTC cron fires them.

**Tech stack:** Cloudflare Workers + D1, vanilla JS dashboard, `node --test` with the fake D1 in `test/worker.test.js`.

**Spec:** `docs/superpowers/specs/2026-12-07-linkedin-posts-and-people-design.md`

## Global constraints
- No code in this plan, by the user's preference. Names, endpoints and test cases are given as plain lines.
- Nothing touches LinkedIn. People's names never go in the repo or PRs.
- Connection notes are 300 characters at most (aim under 200). At most 15 people per run, and at most 3 post entries per run.
- People kinds: `founder`, `recruiter`, `manager`, `engineer`. Actions: `connect_note`, `follow`, `engage`, `email`. People statuses: `new`, `sent`, `skipped`, `accepted`. Post statuses: `draft`, `posted`, `skipped`.
- Agent routes use the existing `/api/agent/` bearer check. Dashboard routes use the existing owner cookie.
- The UI follows the current redesign tokens: one accent, no status dots, Geist, light and dark.

## Review focus
1. The same profile link arriving with a query string, a trailing slash or `http://` dedupes to one person. Test in Task 1.
2. A person already emailed (in `contacts`, matched on lowercased name + employer) is dropped even with a different profile link. Test in Task 1.
3. A body with 16 people, a note over 300 characters, or a bad kind/action gets a 400 and saves nothing. Test in Task 1.
4. A post entry with neither a draft nor a question gets a 400. Re-posting in the same week replaces that week's drafts but keeps entries already marked posted or skipped. Test in Task 2.
5. The 10:00 cron on a Sunday (UTC, from `event.scheduledTime`) fires `leads`, `people` and `posts`. Other days fire `leads` and `people`. Test in Task 4.

---

### Task 1: People storage and agent endpoints

**Files:** `schema.sql`, `src/lib.js` (validator), `src/worker.js` (routes), `test/worker.test.js`, `test/lib.test.js`

**Interfaces:**
- Produces table `people`: id, name, role, company, kind, location, linkedin_url (UNIQUE), reason, signals, activity, note, action, status (default `new`), created_at, updated_at.
- Produces `validatePeople(body)` in `src/lib.js`. It returns a cleaned list, or throws `HttpError(400)` like `validateLeads`. It also normalizes the link to `https://www.linkedin.com/in/<slug>` (lowercase, no query, no trailing slash).
- Produces `POST /api/agent/people` with body `{people:[…]}`. Returns `{saved, skipped}`.
- Produces `GET /api/agent/people/known`. Returns `{people:[{name, company, linkedin_url}]}` from both `people` and `contacts` (name, employer), so the run can avoid spending searches on them.

- [ ] Write failing lib test `validatePeople normalizes LinkedIn links and rejects bad people`:
  - `HTTP://LinkedIn.com/in/Jane-Doe/?utm=x` becomes `https://www.linkedin.com/in/jane-doe`.
  - A non-`/in/` link, a note of 301 characters, kind `ceo`, or 16 people each throw.
- [ ] Write failing worker test `the people run saves new people and skips anyone already known`:
  - Seed a contact named "Jane Doe" at employer "Co".
  - Post 3 people: one "jane doe" at "co" with a new link, one fresh person, and the same fresh person again with a query string on the link.
  - Expect `saved` 1 and `skipped` 2, one row in `people`, and `GET /api/agent/people/known` listing both Jane and the new person.
  - A second identical post saves 0.
- [ ] Run `node --test`. Expected: both new tests FAIL.
- [ ] Add the table to `schema.sql`, `validatePeople` to `src/lib.js`, and both routes next to `/api/agent/leads` in `src/worker.js`. Dedupe with `INSERT OR IGNORE` on linkedin_url plus a lowercase name+company check against `people` and `contacts`.
- [ ] Run `node --test`. Expected: all pass.
- [ ] Commit "People: table and agent endpoints".

### Task 2: Posts storage and agent endpoints

**Files:** `schema.sql`, `src/lib.js`, `src/worker.js`, tests

**Interfaces:**
- Produces table `posts`: id, week (the run's UTC date), idea, why, evidence, audience, draft, question, media, hashtags (comma text), mentions, status (default `draft`), created_at.
- Produces `validatePosts(body)`. Each entry needs `idea` and either `draft` or `question`. There are at most 3 entries and at most 5 hashtags each.
- Produces `POST /api/agent/posts` with body `{posts:[…]}`. It deletes this week's `draft` rows, then inserts.
- Produces `GET /api/agent/posts`. Returns the last 8 weeks' ideas and statuses, so the run doesn't repeat itself.

- [ ] Write failing lib test `validatePosts needs a draft or a question`: an entry with only `idea` throws, a question-only entry passes, and 4 entries throw.
- [ ] Write failing worker test `the Sunday posts run replaces this week's drafts but keeps posted ones`:
  - Post 2 entries, then mark one `posted` directly in the db.
  - Post 2 new entries.
  - Expect 3 rows this week (1 posted plus 2 new drafts). `GET /api/agent/posts` lists all 3 ideas.
- [ ] Run `node --test`. Expected: FAIL.
- [ ] Implement the table, validator and routes.
- [ ] Run `node --test`. Expected: all pass.
- [ ] Commit "Posts: table and agent endpoints".

### Task 3: Dashboard endpoints

**Files:** `src/worker.js`, `test/worker.test.js`

**Interfaces:**
- Produces `GET /api/people`: status `new` first, newest first, at most 60 rows.
- Produces `POST /api/people/:id/status` with body `{status}`, where status is one of the people statuses.
- Produces `GET /api/posts`: the latest week's entries plus any older `draft`.
- Produces `POST /api/posts/:id/status` with body `{status}`.

- [ ] Write failing test `people and posts can be marked sent, accepted, posted or skipped from the dashboard`:
  - Status changes persist.
  - Status `bogus` gets a 400.
  - Without the owner cookie, the request gets a 401.
- [ ] Run, FAIL. Implement next to the leads dashboard routes. Run, all pass.
- [ ] Commit "People and posts: dashboard endpoints".

### Task 4: Fire the runs from the existing cron

**Files:** `src/worker.js` (`scheduled`), `test/worker.test.js` (existing leads test at the `'0 10 * * *'` call)

**Interfaces:** `scheduled` on `LEADS_CRON` fires `leads`, then `people`, then `posts` when `new Date(event.scheduledTime).getUTCDay() === 0`. Each fire is caught on its own, so one failure doesn't stop the others.

- [ ] Update the existing leads test to pass `scheduledTime` for a Monday and expect `['leads','people']`.
- [ ] Add test `on Sundays the morning cron also starts the posts run`: with a Sunday `scheduledTime`, expect `['leads','people','posts']`.
- [ ] Run, FAIL. Implement. Run, all pass.
- [ ] Commit "Morning cron also starts people, and posts on Sundays".

### Task 5: Rules files for the routine

**Files:** create `research/PEOPLE.md` and `research/POSTS.md`; modify `research/INSTRUCTIONS.md` line 7 to route `people` and `posts`.

- [ ] `PEOPLE.md`:
  - The user's network rules, adapted. Payload mode `people`. Scale to 15 a day: 5 founders/CTOs, 4 recruiters/talent partners, 3 managers, 3 engineers. Geography 75/15/10 SF/Utah/other. Look beyond the YC list.
  - Steps: `GET /api/agent/profile` (read the work-authorization line in notes; if missing, say so in the run summary). `GET /api/agent/people/known`. Find candidates. Confirm each profile link through search results that match name and company, never by opening LinkedIn.
  - Activity: one search per finalist. Read the post date from the activity ID in the link (the ID shifted right by 22 bits is milliseconds since epoch). Within 30 days is "very active", within 60 days is "active", otherwise "unknown".
  - Exclude companies that explicitly conflict with the user's work authorization. Unknown is not a conflict.
  - Notes under 200 characters, different by kind, no unverified claims. Action defaults to `connect_note` (Premium).
  - Post to `/api/agent/people`. Fewer than 15 is fine.
- [ ] `POSTS.md`:
  - The user's content rules verbatim, plus their Playwright post as the voice reference.
  - Sources: `gh api` for akv-iu repos and recent commits, the weekly fixes PR body, `GET /api/agent/report`, `GET /api/agent/posts` (avoid repeats), and public HN or blogs for what founders are discussing.
  - 2 entries. If evidence is thin, the entry is a question instead.
  - Post to `/api/agent/posts`.
- [ ] Self-check both files against the spec's "How it works" section. Commit "Routine rules for people and posts".

### Task 6: Dashboard UI

**Files:** `public/app.js`, `public/index.html` (nav), `public/style.css`

**Interfaces:** consumes the Task 3 endpoints. Adds route `#/posts` → `postsView`. Adds a `copyButton(text)` helper (using `navigator.clipboard.writeText`, label "Copied" for 2 seconds). `navCounts` adds the Posts count (drafts).

- [ ] Today: add a "People to connect" section under the board.
  - Each row shows name, role, company, kind, reason, signals, activity and the note.
  - Buttons: Copy note, Open profile (new tab), Sent, Skip, Accepted.
  - Rows with status `new` show first. The section is hidden when empty.
- [ ] Posts page: this week's entries.
  - Shows idea, why, evidence, audience, the draft in a readable block, media, hashtags and mentions.
  - Buttons: Copy draft, Posted, Skip. A question entry shows the question instead of a draft.
  - Empty state: "Drafts arrive on Sunday morning."
- [ ] Nav: add Posts after Leads.
- [ ] Verify on `npx wrangler dev` with seeded rows, in light and dark: copy works, status buttons update the row, and empty states render.
- [ ] Commit "Dashboard: people to connect on Today, Posts page".

### Task 7: Ship and first real runs

- [ ] Run `npm test`. Expected: all pass.
- [ ] Create the two tables on live D1 with `npx wrangler d1 execute outreach-lite --remote --file schema.sql`. Every statement is `IF NOT EXISTS`, so existing data is untouched.
- [ ] Run `npx wrangler deploy`. Push to main.
- [ ] Fire one `people` run and one `posts` run through the routine trigger. Check the dashboard for:
  - people count, links, activity and note lengths
  - whether both drafts follow the rules (no hooks, no forced question, nothing invented)
- [ ] Report to the user what came back, including the searches used, before the first scheduled run.
