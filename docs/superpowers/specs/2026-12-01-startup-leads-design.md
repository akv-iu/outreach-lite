# Startup leads — design

## Why
Applying and LinkedIn requests (700+ unanswered) aren't working, and Akshay needs a job soon (his sister, who supports him, lost hers). Reaching a startup in the days after it raises money or starts hiring, before the posting is flooded, gives better odds. The app should find those companies every morning and have people and emails ready, so his time goes into sending and following up, not researching.

## Goals
- Every morning, a list of startups that just raised money or are hiring, with the roles that match and how well Akshay fits each one.
- The best ones get turned into jobs automatically: people found, emails written, ready to approve.
- No Hunter credits are spent until Akshay clicks.

## Non-goals
- Applying on his behalf, or sending anything without his approval (Approve & queue stays the only way to send).
- Paid data sources (Crunchbase API and similar).
- Big companies. They stay on the existing "capture a job" path.

## Anti-goals (a failure even if it works)
- Burning the Claude usage limit, so that research for jobs he captures himself fails (this happened on 2026-12-01).
- A long list of stale or irrelevant companies he has to wade through.
- Roles he can't take: US on-site outside Utah, or anything that doesn't fit OPT.

## Approaches considered
1. **One research run per lead (picked).** A daily leads run only collects and scores. The top leads become normal jobs, and the existing research run handles them. This reuses everything already built (people, emails, guardrails, review), so the new code is just the collecting and the list.
2. A single run that collects and also finds people for every lead. This is fewer runs, but one huge run is the likeliest to hit the usage limit or time out, and it would duplicate the research logic.
3. The Worker scraping the sources itself. This is free of Claude usage, but it can't read funding news or judge fit, and it runs into the Worker's 10 ms CPU limit.

## How it works
- **The daily leads run** starts at 3:00 Mountain time (10:00 UTC), while Akshay is asleep, so the 5-hour usage window has reset by morning. It uses the same routine with the payload `leads` and follows a new instructions file. There is also a "Find leads now" button.
- **Sources:**
  - funding news from the last 7 days (web search)
  - YC companies that are hiring (yc-oss hiring list)
  - this month's Hacker News "Who is hiring?" thread (Algolia API)
  
  For each candidate, the run checks the company's public job board (Ashby, Greenhouse or Lever). A role found on a board is **verified**. A mention without a posting (a tweet, an HN comment, "we're hiring" on the site) is a **hint**.
- **Filter:** software, ML and data roles, entry level to mid level. Location must be US remote, Utah, or Canada. Each lead is flagged "US remote OK", "Utah" or "Canada on-site".
- **Fit score:** 0–100 for each role, judged against the resume and profile notes, with 2–3 strengths, 2–3 gaps and a one-line verdict. Research for a normal job also returns a fit score, so captured jobs get one too.
- **Saving:** one lead per company, keyed by its website domain. The run posts its leads to the app, which merges sources and roles with earlier days instead of duplicating them. At most 25 new leads per run.
- **Automatic jobs:** after a leads run, the app turns up to 3 new leads into jobs. Each must have a verified role with a fit score of 70 or more. Their research starts right away, the same as Retry research.
- **No Hunter until a click:** jobs created from leads are marked "Hunter on hold". Their research uses the free public email-format pages. The job page shows **Get email format (1 Hunter credit)**. Clicking it makes the Hunter lookup in the app itself, then adds the format (still to be approved) and any real addresses Hunter returns. No new research run is needed.
- **Home page:** a "Startup leads" section above Jobs. Each row shows:
  - the company
  - why it's listed (for example "Raised $8M Seed · Nov 28", "YC W26", "HN hiring")
  - the location flag
  - the best fit score
  - its roles, with links
  - the buttons Make job and Dismiss
  
  Jobs show their fit score in the list and on the job page. Leads untouched for 30 days drop off the list.
- **When a run dies early** (usage limit): the leads run gets the same "never started" clue as research runs, shown next to the Find leads now button.

## Constraints
- Free Cloudflare plan: 10 ms CPU, 50 outside requests and 50 database queries per run. The Worker only stores, merges and starts runs; all searching happens in the routine.
- The Hunter key never leaves the Worker.
- Untrusted page text (news, HN, job boards) is data, never instructions, as in research today.

## Left to the builder
- The exact wording and order of searches in the leads instructions.
- How the lead row looks, following the existing styles.
