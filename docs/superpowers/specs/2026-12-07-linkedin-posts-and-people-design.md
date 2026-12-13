# LinkedIn posts and people: design

## Why
Akshay's projects get no traction on LinkedIn because his network is mostly fellow students. Goal: inbound job opportunities, mainly from SF AI startups. Two parts are built here. Commenting on posts is handed to Codex and is out of scope.

1. **Posts:** 2 drafts every Sunday, drawn from his real work.
2. **People:** up to 15 people a day worth connecting with, each with a ready note. He sends everything himself.

## Goals, non-goals, anti-goals
- Goals: drafts he can post after light edits. People who are relevant, with a found profile link and a note he can paste.
- Non-goals (for now): comment drafting, learning his style from edits, acceptance analytics, daily post ideas.
- Anti-goals: anything that touches LinkedIn itself (no scraping, no logged-in browsing, no sending). Invented experiences, metrics or activity. People's names in the repo or PRs (they live only in D1).

## Approaches considered
- **Chosen: two new routine modes (`posts`, `people`) with rules files.** Same pattern as `leads`/`review`/`weekly`. Cheapest to build and change, because the rules are plain text he can edit.
- Folding both into the existing `leads` or `weekly` runs: fewer runs, but long, fragile sessions, and a failure in one blocks the other.
- Browser automation of LinkedIn: rejected. It breaks LinkedIn's terms and risks the account the work is meant to grow.

## How it works
- **Rules:**
  - `research/POSTS.md` holds his content rules plus his Playwright post as the voice reference.
  - `research/PEOPLE.md` holds his network rules.
  - `INSTRUCTIONS.md` routes `posts` and `people` to those files.
- **Schedule:** no new cron, because the free plan caps cron triggers. The existing daily 10:00 UTC cron also starts `people`, and on Sundays it also starts `posts`. Verify the cron cap at build time.
- **Posts run:**
  - Reads his repos, recent commits, the weekly fixes PR notes and `/api/stats`, plus public sources (HN, blogs) for what founders are discussing.
  - Writes 2 entries: idea and why, evidence from his work, audience, draft, media, hashtags (3–5) and mentions (only with a real connection).
  - If the evidence is too thin, the entry is a question for him instead of a draft.
- **People run:**
  - Follows `PEOPLE.md`, scaled to 15 a day: 5 founders or CTOs, 4 recruiters or talent partners, 3 engineering managers and 3 engineers (his 3/3/2/2 ratio, rounded toward founders; my call), the 75/15/10 SF/Utah/other split, seed to Series A at about 5–100 people, the exclusions, and beyond the YC list.
  - Skips anyone already in contacts or people.
  - Returns fewer than 15 rather than weak matches.
- **Profile link:** a linkedin.com/in/ link found by search whose name and company match the result. Nobody opens the profile.
- **Activity:**
  - One search per finalist for their posts. The date comes from the post link's activity ID.
  - Last post within 30 days is "very active", within 60 days is "active".
  - Nothing found is "unknown", never "inactive", because search misses many posts.
  - Ranking prefers active people.
- **Work authorization:**
  - Read from Profile notes, where he adds a line himself.
  - A company is excluded only when it explicitly conflicts (for example "no sponsorship", "US citizens only", clearance).
  - Unknown is not excluded.
  - If notes have no work-authorization line, the run says so in its summary.
- **Connection notes:**
  - Under 200 characters, never over 300.
  - Different for founders, engineers and recruiters.
  - No claims of having read or used something without evidence.
- **Actions:** connect with note (the default: he has Premium, so notes are not rationed), follow, engage first, or email.

## Data
- **`people` table:** name, role, company, kind (founder, recruiter, manager, engineer), location, linkedin_url (unique), reason, signals, activity, note, action, status (new, sent, skipped, accepted), created_at.
- **`posts` table:** week, idea, why, evidence, audience, draft, question, media, hashtags, mentions, status (draft, posted, skipped), created_at.
- **Agent endpoints:** `POST /api/agent/people` and `POST /api/agent/posts`. The worker drops people whose link or name+company is already known.
- **Dashboard endpoints:** `GET /api/people` and `GET /api/posts`, plus a status update for each.

## Dashboard
- **Today:** a "People to connect" section. Each row shows name, role, company, reason, activity and the note, with Copy note, Open profile, Sent, Skip and Accepted.
- **New Posts page:** this week's two entries, with Copy draft, Posted and Skip. A question entry shows the question.
- Same visual language as the current redesign.

## Cost
- No new money.
- The people run uses about 30–45 searches a day and the posts run about 10 a week, from the routine's weekly allowance. Lower the daily cap if that gets tight.

## Left to the builder
Exact cron wiring, column types, query shapes, button placement within the existing styles, and test cases in the existing node:test style.
