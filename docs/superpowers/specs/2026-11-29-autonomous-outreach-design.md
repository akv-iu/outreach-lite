# Outreach Lite v0.2: design

This is a personal tool. It only has to work; it doesn't need to be polished. You make just three decisions: which job, which email format, and when to send.

## How it works

1. **Click the extension** on a job page. The job shows up in the dashboard by itself. The page text is saved with it, so hiring-team names come through too.
2. **A Claude cloud run starts.** It:
   - works out the company's size and email domain
   - finds people with public source links. Big company: 15 recruiters and 15 engineers. Startup (under ~200 people): most of the team, up to 30. Hiring-team names go first. "Engineers" means decision makers on the hiring team (EMs, directors, tech leads, staff/principal; CTO at a startup). Search starts in the job's city, then widens to the metro/state, then HQ, then elsewhere. Better fewer good people than padding.
   - says you're local when your profile location is near the job.
   - proposes an email format, using Hunter and public "email format" pages
   - writes 2 emails (one for recruiters, one for engineers), each with a follow-up. They use `{first_name}` and draw on your profile.
3. **Open the job.** You see the proposed format with its evidence. **Accept** it, or paste the correct format. You do this once per company.
4. **Review.** People are listed as recruiters and engineers, all ticked. Untick anyone you want to skip, and edit the emails if needed.
5. **Approve & send.** Each person gets their email from your Gmail, with their name filled in and your resume attached.
6. **Replies and bounces** are picked up from Gmail whenever you open the dashboard.
7. **7 days later**, anyone who hasn't replied shows up under **Follow-ups due** with a draft. Approve it and it goes out in the same thread. There's only ever one follow-up.

There's also a **Profile page** for your resume PDF, GitHub, LinkedIn and notes. Every run reads it.

## Rules

- Nothing is sent without your click.
- No address is built from a format you haven't approved.
- Nobody is emailed twice, even across different jobs.
- Nobody who replied or bounced gets a follow-up.
- People come from public sources only. No logged-in LinkedIn scraping.

## Tech

- **Cloudflare Worker (free) + D1 (SQLite).** v0.1's tables carry over, and it starts with an empty database. The dashboard sends one email per request so it stays under the free plan's 10 ms CPU limit.
- **Google sign-in, locked to your account.** The same sign-in grants Gmail send and read-status. Google requires signing in again every 7 days.
- **Claude Code routine** on this private GitHub repo. Saving a job starts the routine through its API trigger, and the run posts results back to the Worker with a secret token. Runs count against your Pro usage.

## Test results (2026-11-29)

1. **Web search in a routine works.** People come from search results. A LinkedIn result title like "Name – Title – Company | LinkedIn" is enough as the source. LinkedIn pages are not fetched, and `linkedin.com` stays blocked.
2. **Hunter's MCP doesn't work unattended** because it needs a sign-in. **Hunter's REST API works** when the run calls it with `curl`. The key is a network secret (`X-API-KEY` on `api.hunter.io`), so the run never sees it. Hunter and the format-tracker sites can disagree (Stripe: Hunter says `{first}{last}`, trackers say `{first}`), which is why you approve the format.
3. **Gmail bounce threading:** not yet checked. The plan assumes Gmail threads the bounce with the original message. If it doesn't, bounces get marked by hand.

**Cloud environment:** Limited network. Allowed domains are `*.hunter.io` and `outreach-lite.akshayviswanathgrad.workers.dev`.

## Not in v0.2

Apollo, LinkedIn messages, auto-send, email verification credits, reminders outside the dashboard.
