# Morning startup leads run

Find startups that are hiring people like Akshay and post them to the app. `APP` and the agent token work as in `INSTRUCTIONS.md` (same `curl` headers). Never send email and never call Hunter.

## Who Akshay is looking for
- **Roles:** software engineer or AI/ML engineer (backend, full-stack, applied AI, LLM/agents). Skip senior, staff, lead, principal, manager, and anything asking for 4+ years.
- **Experience:** Akshay has about 3 years. Good: new grad, 0-2 years, 1-3 years, "junior", "early career", or no years stated.
- **Where:** US remote, Utah, or Canada. Label each lead `"US remote OK"`, `"Utah"` or `"Canada on-site"`.
- Read his resume and notes once: `curl -s $APP/api/agent/profile > /tmp/profile.json` (fields `notes`, `resume_b64`, `location`).

## Only new postings: first posted in the last 48 hours, never a repost
Every role needs `posted_at`: when the posting was **first** published (ISO time). The app drops roles older than 48 hours, roles without a date, and roles it has seen on an earlier day. Where the date comes from:
- **Greenhouse:** `https://boards-api.greenhouse.io/v1/boards/<slug>/jobs` → use `first_published` (not `updated_at`; a repost changes `updated_at` only).
- **Lever:** `https://api.lever.co/v0/postings/<slug>` → `createdAt` (milliseconds).
- **Ashby:** `https://api.ashbyhq.com/posting-api/job-board/<slug>` → `publishedAt`.
- **Hacker News:** the comment's `created_at`. Only comments from the last 48 hours: `https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_<thread id>&numericFilters=created_at_i><now minus 172800>&hitsPerPage=200`.
- **Anything else** (careers page, Work at a Startup, Wellfound): a date shown on the posting itself ("Posted 1 day ago" → work out the time). No date shown → skip it.
- Set `"repost": true` if the page says "Reposted", or the same company had the same title open more than 48 hours ago (an older posting with the same title on its board).

## Sources (use all of them)
1. **Fresh funding:** web search for seed / Series A / Series B announcements in the US and Canada from the last 7 days (TechCrunch, Crunchbase News, BetaKit for Canada, company blogs, press releases). AI and developer tools first.
2. **YC companies hiring:** `curl -s https://yc-oss.github.io/api/companies/hiring.json` (filter to recent batches and to US/Canada/remote).
3. **Hacker News "Who is hiring?"** for this month: find the thread with `curl -s "https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&query=who%20is%20hiring"`, then its comments with `https://hn.algolia.com/api/v1/items/<id>`. Keep posts that match the roles and places above.

## If those sites are blocked (common in this cloud session)
Don't stop. Web search works, so use it for every source instead:
- **Open roles straight from job boards:** search with the allowed-domains option set to one board at a time: `jobs.ashbyhq.com`, `boards.greenhouse.io` / `job-boards.greenhouse.io`, `jobs.lever.co`, `workatastartup.com`, `wellfound.com`. Queries such as "AI Engineer remote", "Software Engineer new grad", "Founding Engineer 1-3 years", "Software Engineer Toronto", "Software Engineer Salt Lake City", "LLM engineer". Run at least 12 searches.
- **Funding:** web search "raises seed", "Series A", "BetaKit raises" for the last 7 days, then search that company's name on the job boards above.
- **YC:** search `workatastartup.com` and "YC S25/W26/S26/F25 hiring software engineer".
- **Hacker News:** search "Who is hiring" with the allowed domain `news.ycombinator.com` and read the snippets.

A search result whose URL is a job-board posting, and whose title or snippet shows the role **and when it was posted**, counts as `"verified": true` with that URL and that `posted_at`. No posting date → skip it. A funding article that says "plans to hire engineers" is a hint. Post what you find, even if it's only 5 leads. Posting nothing is a failed run.

## Check the roles
For each company, look for its job board: `jobs.ashbyhq.com/<slug>`, `boards.greenhouse.io/<slug>` (API: `https://boards-api.greenhouse.io/v1/boards/<slug>/jobs`), `jobs.lever.co/<slug>` (API: `https://api.lever.co/v0/postings/<slug>`), or the careers page.
- A matching role found on the board is `"verified": true` with its URL.
- A hint (funding news says "hiring engineers", an HN post without a board link) is `"verified": false`.
- Skip companies with no matching role and no hint.

## Fit score
Score each lead 0-100 against the resume, the same way as job research: matching skills, years asked (0-3 ideal), visa or citizenship requirements (must-have citizenship or clearance → under 30). `fit_notes`: one or two short lines with strengths, gaps, verdict.

## Post
Fewer, fresher leads are better than many old ones. Aim for 5-30 leads, one per company, keyed by the company's email domain (e.g. `acme.ai`). Write `/tmp/leads.json`:
```
{ "leads": [ { "company": "Acme", "domain": "acme.ai", "why": "Raised $12M Series A on Nov 28 (TechCrunch)",
  "source_url": "https://...", "location": "US remote OK", "fit": 78, "fit_notes": "Strong: Python, LLM agents. Gap: Rust. Verdict: apply.",
  "roles": [ { "title": "AI Engineer", "url": "https://jobs.ashbyhq.com/acme/123", "verified": true, "years": "1-3",
  "posted_at": "2026-12-03T17:57:49Z", "repost": false } ] } ] }
```
`curl -s -X POST -H 'Content-Type: application/json' --data @/tmp/leads.json $APP/api/agent/leads`

A `400` names the problem: fix and post again, up to 2 more times. The app turns the best 3 (verified role, fit 70+) into jobs and starts their research. Finish with one line: how many leads, how many verified, and the top 3.
