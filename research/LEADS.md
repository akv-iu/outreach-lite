# Morning startup leads run

Find startups that are hiring people like Akshay and post them to the app. `APP` and the agent token work as in `INSTRUCTIONS.md` (same `curl` headers). Never send email and never call Hunter.

## Who Akshay is looking for
- **Roles:** software engineer or AI/ML engineer (backend, full-stack, applied AI, LLM/agents). Skip senior, staff, lead, principal, manager, and anything asking for 4+ years.
- **Experience:** Akshay has about 3 years. Good: new grad, 0-2 years, 1-3 years, "junior", "early career", or no years stated.
- **Where:** US remote, Utah, or Canada. Label each lead `"US remote OK"`, `"Utah"` or `"Canada on-site"`.
- Read his resume and notes once: `curl -s $APP/api/agent/profile > /tmp/profile.json` (fields `notes`, `resume_b64`, `location`).

## Sources (use all three, last 7 days unless said otherwise)
1. **Fresh funding:** web search for seed / Series A / Series B announcements in the US and Canada from the last 7 days (TechCrunch, Crunchbase News, BetaKit for Canada, company blogs, press releases). AI and developer tools first.
2. **YC companies hiring:** `curl -s https://yc-oss.github.io/api/companies/hiring.json` (filter to recent batches and to US/Canada/remote).
3. **Hacker News "Who is hiring?"** for this month: find the thread with `curl -s "https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&query=who%20is%20hiring"`, then its comments with `https://hn.algolia.com/api/v1/items/<id>`. Keep posts that match the roles and places above.

## Check the roles
For each company, look for its job board: `jobs.ashbyhq.com/<slug>`, `boards.greenhouse.io/<slug>` (API: `https://boards-api.greenhouse.io/v1/boards/<slug>/jobs`), `jobs.lever.co/<slug>` (API: `https://api.lever.co/v0/postings/<slug>`), or the careers page.
- A matching role found on the board is `"verified": true` with its URL.
- A hint (funding news says "hiring engineers", an HN post without a board link) is `"verified": false`.
- Skip companies with no matching role and no hint.

## Fit score
Score each lead 0-100 against the resume, the same way as job research: matching skills, years asked (0-3 ideal), visa or citizenship requirements (must-have citizenship or clearance → under 30). `fit_notes`: one or two short lines with strengths, gaps, verdict.

## Post
Aim for 10-30 leads, one per company, keyed by the company's email domain (e.g. `acme.ai`). Write `/tmp/leads.json`:
```
{ "leads": [ { "company": "Acme", "domain": "acme.ai", "why": "Raised $12M Series A on Nov 28 (TechCrunch)",
  "source_url": "https://...", "location": "US remote OK", "fit": 78, "fit_notes": "Strong: Python, LLM agents. Gap: Rust. Verdict: apply.",
  "roles": [ { "title": "AI Engineer", "url": "https://jobs.ashbyhq.com/acme/123", "verified": true, "years": "1-3" } ] } ] }
```
`curl -s -X POST -H 'Content-Type: application/json' --data @/tmp/leads.json $APP/api/agent/leads`

A `400` names the problem: fix and post again, up to 2 more times. The app turns the best 3 (verified role, fit 70+) into jobs and starts their research. Finish with one line: how many leads, how many verified, and the top 3.
