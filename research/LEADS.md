# Morning startup leads run

Find startups that are hiring people like Akshay and post them to the app. `APP` and the agent token work as in `INSTRUCTIONS.md` (same `curl` headers). Never send email and never call Hunter.

## Who Akshay is looking for
- **Roles:** software engineer or AI/ML engineer (backend, full-stack, applied AI, LLM/agents). Skip senior, staff, lead, principal and manager titles, and anything whose minimum is more than 3 years ("4+", "5+").
- **Experience:** Akshay has about 3 years. Good: new grad, 0-2, 1-3, 2-4, 3-5 years, "junior", "early career", "mid-level", or no years stated.
- **Where:** anywhere in the US, remote, hybrid or on-site, or Canada. Label each lead with where the role is, e.g. `"US remote OK"`, `"San Francisco, CA on-site"`, `"New York, NY hybrid"`, `"Toronto on-site"`.
- Read his resume and notes once: `curl -s $APP/api/agent/profile > /tmp/profile.json` (fields `notes`, `resume_b64`, `location`, `work_auth` (his work authorization; if it's empty, use a line starting "Work authorization" in `notes`)).

## Only new postings: first posted in the last 7 days, never a repost
Every role needs `posted_at`: when the posting was **first** published (ISO time). The app drops roles older than 7 days, roles without a date, and roles it has seen on an earlier day. Where the date comes from:
- **Greenhouse:** `https://boards-api.greenhouse.io/v1/boards/<slug>/jobs` → use `first_published` (not `updated_at`; a repost changes `updated_at` only).
- **Lever:** `https://api.lever.co/v0/postings/<slug>` → `createdAt` (milliseconds).
- **Ashby:** `https://api.ashbyhq.com/posting-api/job-board/<slug>` → `publishedAt`.
- **Hacker News:** the comment's `created_at`. Only comments from the last 7 days: `https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_<thread id>&numericFilters=created_at_i><now minus 604800>&hitsPerPage=200`.
- **Anything else** (careers page, Work at a Startup, Wellfound): a date shown on the posting itself ("Posted 1 day ago" → work out the time). No date shown → skip it.
- Set `"repost": true` if the page says "Reposted", or the same company had the same title open more than 7 days ago (an older posting with the same title on its board).

## Sources (use all of them, and keep going)
Most good roles are on-site or hybrid at startups that never trend on HN, so cast a wide net: run **at least 15 web searches** and check **at least 40 company job boards** before posting. Don't stop after the first few sources come back thin.

1. **Fresh funding:** web search for seed / Series A / Series B announcements in the US and Canada from the last 7 days (TechCrunch, Crunchbase News, BetaKit for Canada, company blogs, press releases). AI and developer tools first.
2. **YC companies hiring:** `curl -s https://yc-oss.github.io/api/companies/hiring.json` (filter to recent batches and to US/Canada/remote).
3. **Work at a Startup (YC):** `workatastartup.com/jobs` filtered to engineering; postings show their age.
4. **Built In:** `builtin.com/jobs/dev-engineering` and the city sites (`builtinsf.com`, `builtinnyc.com`, `builtinla.com`, `builtinseattle.com`, `builtinaustin.com`, `builtinboston.com`, `builtinchicago.com`, `builtincolorado.com`). Each posting shows when it went up.
5. **Wellfound:** `wellfound.com/role/software-engineer` and `wellfound.com/role/machine-learning-engineer`, newest first.
6. **VC portfolio job boards** (they list every portfolio company's openings with dates): `jobs.a16z.com`, `jobs.sequoiacap.com`, `jobs.greylock.com`, `jobs.accel.com`, `jobs.generalcatalyst.com`, `jobs.lsvp.com`, `jobs.kleinerperkins.com`.
7. **The boards directly, by search:** web search `site:jobs.ashbyhq.com`, `site:boards.greenhouse.io`, `site:jobs.lever.co` with "software engineer" or "AI engineer" and a city or "remote", limited to the past week.
8. **Hacker News "Who is hiring?"** for this month: find the thread with `curl -s "https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&query=who%20is%20hiring"`, then its comments with `https://hn.algolia.com/api/v1/items/<id>`. Keep posts that match the roles and places above.

## If those sites are blocked (common in this cloud session)
Don't stop. Web search works, so use it for every source instead:
- **Open roles straight from job boards:** search with the allowed-domains option set to one board at a time: `jobs.ashbyhq.com`, `boards.greenhouse.io` / `job-boards.greenhouse.io`, `jobs.lever.co`, `workatastartup.com`, `wellfound.com`. Queries such as "AI Engineer remote", "Software Engineer new grad", "Founding Engineer 1-3 years", "Software Engineer Toronto", "Software Engineer Salt Lake City", "LLM engineer". Run at least 12 searches.
- **Funding:** web search "raises seed", "Series A", "BetaKit raises" for the last 7 days, then search that company's name on the job boards above.
- **YC:** search `workatastartup.com` and "YC S25/W26/S26/F25 hiring software engineer".
- **Hacker News:** search "Who is hiring" with the allowed domain `news.ycombinator.com` and read the snippets.

A search result whose URL is a job-board posting, and whose title or snippet shows the role **and when it was posted**, counts as `"verified": true` with that URL and that `posted_at`. No posting date → skip it. A funding article that says "plans to hire engineers" is a hint. Built In, Wellfound and the VC boards also show up in search with posting dates. Post what you find, even if it's only 5 leads. Posting nothing is a failed run.

## Check the roles
For each company, look for its job board: `jobs.ashbyhq.com/<slug>`, `boards.greenhouse.io/<slug>` (API: `https://boards-api.greenhouse.io/v1/boards/<slug>/jobs`), `jobs.lever.co/<slug>` (API: `https://api.lever.co/v0/postings/<slug>`), or the careers page.
- A matching role found on the board is `"verified": true` with its URL.
- A hint (funding news says "hiring engineers", an HN post without a board link) is `"verified": false`.
- Skip companies with no matching role and no hint.

## Fit score
Score each lead 0-100 against the resume, the same way as job research: matching skills, years asked (0-3 ideal, 3-5 fine), work authorization (a posting that rules out his `work_auth`, such as "no sponsorship", "US citizens only" or "clearance required", → under 30; if it doesn't say, it isn't a conflict). `fit_notes`: one or two short lines with strengths, gaps, verdict.

## Post
Aim for 15-40 leads, one per company, keyed by the company's email domain (e.g. `acme.ai`). Write `/tmp/leads.json`:
```
{ "leads": [ { "company": "Acme", "domain": "acme.ai", "why": "Raised $12M Series A on Nov 28 (TechCrunch)",
  "source_url": "https://...", "location": "US remote OK", "fit": 78, "fit_notes": "Strong: Python, LLM agents. Gap: Rust. Verdict: apply.",
  "roles": [ { "title": "AI Engineer", "url": "https://jobs.ashbyhq.com/acme/123", "verified": true, "years": "1-3",
  "posted_at": "2026-12-03T17:57:49Z", "repost": false } ] } ] }
```
`curl -s -X POST -H 'Content-Type: application/json' --data @/tmp/leads.json $APP/api/agent/leads`

A `400` names the problem: fix and post again, up to 2 more times. The app turns the best 5 (verified role, fit 60+) into jobs and starts their research. Finish with one line: how many leads, how many verified, how many searches and boards you checked, and the top 5.

## Emerging opportunities (after posting leads)
Openings with no job posting yet: cohorts, academies, associate or graduate programs, rotational programs, early-career initiatives, new AI or engineering teams, team expansions, new products, founder or recruiter hiring statements. They are saved separately, kept past the 7-day window, and never become jobs by themselves. The rules above for postings don't change.

**Recheck first.** `curl -s $APP/api/agent/opportunities/due` gives at most 3 saved ones to look at again. For each, search for what changed since its `last_checked` (a new cohort date, an application link, an ended program) and post it back to `$APP/api/agent/opportunities` in the same shape as below, keeping the same `company` and `initiative`. Nothing new is fine: post it unchanged.

**Then search for new ones.** Run at least 8 searches with different wordings, from official announcements, engineering blogs, leadership interviews, recruiting events, university recruiting pages, past cohort announcements, partner announcements, public hiring posts found through search, and expired postings. Start from these and make your own from Akshay's resume and from what you find today; not only AI or forward-deployed roles:
"forward deployed engineer" cohort · "AI engineering" academy hiring · "associate forward deployed engineer" program · "AI talent" graduate cohort · "engineering academy" recruitment · "AI consulting" early career program · "next cohort" software engineering · "AI engineering team" hiring expansion

For each real find, sort what you know into `confirmed` (on a page you read, with the page in `evidence`), `inferred` (your reasoning, worded as likely) and `unknown`. Pick the status as in `research/OPPORTUNITY.md` ("Pick the status"): funding alone is `signal`, an old announcement is `historical`, and `active` needs a live application link. Post each one:
`curl -s -X POST -H 'Content-Type: application/json' --data @/tmp/opp.json $APP/api/agent/opportunities` with the same fields as in `research/OPPORTUNITY.md` ("Post the findings"). Up to 5 new ones a run, best fit first. The app merges the same company and initiative into one record. A find with fit 60+ that isn't `insufficient` becomes an email job for that company (one per company), so score fit honestly. Add one line to your summary: how many rechecked, how many new.
