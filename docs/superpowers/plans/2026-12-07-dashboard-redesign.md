# Dashboard redesign: implementation plan

**Goal:** A sidebar, a Today board, light and dark themes, and a job page that leads with the next step.
**Architecture:** Same vanilla JS dashboard (public/app.js, style.css, index.html). One set of CSS colour tokens with light and dark values. One small server addition so Today can show replies.
**Spec:** docs/superpowers/specs/2026-12-07-dashboard-redesign-design.md

## Global constraints
- No framework, no build step, no new npm dependency. Geist comes from Google Fonts.
- One accent per theme: #c2410c in light, #f0a35e in dark, used only for things that need action.
- No status dots, glows, gradients, shadowed cards or em dashes in UI text. Corners: 6px on controls, 8px on panels.
- Existing hash routes keep working: #/job/N, #/leads, #/review, #/stats, #/profile, and #capture from the extension.

## Review focus
- No jobs at all: Today shows "Nothing needs you right now" and a way to add a job, not empty columns.
- A job that is researching and also has queued emails appears once, under In progress.
- The theme toggle survives a reload and doesn't flash the wrong theme on load.
- Phone width: the sidebar becomes a top bar and the board stacks into one column.
- The Gmail permission bar and notices still show with the sidebar layout.

---

### Task 1: Replies in the jobs list (server)
**Files:** src/worker.js (GET /api/jobs), test/worker.test.js
- Test: "the jobs list says who replied and links the Gmail thread". A job with one Replied recruiter contact returns `reply` with name, kind, gmail_thread_id and when (checked_at); a job with no reply returns `reply` null.
- Change: GET /api/jobs adds `reply` per job, from its most recent Replied contact.
- Verify: npm test, all pass. Commit.

### Task 2: Theme, font and sidebar shell
**Files:** public/index.html, public/style.css, public/app.js (route, navCounts, gmailBar)
- index.html: Geist link; a small inline script in the head that sets the saved theme before paint (prevents a flash); the header becomes a sidebar `<nav>` with Today (#/), All jobs (#/jobs), Leads, a gap, Review, Stats, Profile, and a theme button at the bottom.
- style.css: replace the colour variables with light values plus a dark set under `[data-theme=dark]` and under `prefers-color-scheme: dark` when no theme is saved. Every existing rule keeps using the variables. Remove section shadows. Below 760px the sidebar becomes a top bar.
- app.js: route() marks the current link and handles #/jobs; navCounts() fills counts for Today (needs-you count), All jobs, Leads, Review. The theme button cycles light and dark and saves the choice in localStorage.
- Verify: load every page in both themes; screenshot.

### Task 3: Today and All jobs
**Files:** public/app.js, public/style.css
- todayView (#/): date heading, the line "N jobs need you", reply lines (company, who, Open the reply linking to the Gmail thread), then four columns from /api/jobs stage and /api/followups:
  - Needs you: Approve format, Ready to send, Research failed, No people found (link to the job), plus "Follow-ups due (N)" linking to #/jobs
  - In progress: Researching (with researchLine) and Sending ("N of M sent")
  - Waiting: Emailed with no reply, newest first, 3 shown then "N more" to #/jobs
  - Replied
  - Profile setup prompt stays at the top when the profile is incomplete. Empty state when there are no jobs.
- jobsView (#/jobs): today's stats strip, follow-ups due, Add a job and the jobs list, moved unchanged from homeView. Auto refresh and the Gmail sync move with it; Today runs the sync too.
- Verify: screenshot both themes with live data; check the review-focus cases.

### Task 4: Job page leads with the next step
**Files:** public/app.js (jobView), public/style.css
- Order: header, format approval (when not approved), People with the send bar, then Emails folded in a `<details>` titled "Emails (recruiter and engineer versions)", open only when nothing has been sent yet and there are no people.
- "← All jobs" goes to #/jobs.
- Verify: screenshot a job awaiting format and a sent job.

### Task 5: Restyle pass and ship
**Files:** public/style.css, public/app.js (stats chart colours)
- Leads, Review, Stats, Profile pick up the new look; chart colours come from variables and stay readable in dark (re-run the palette validator for the dark surface).
- Verify: npm test; screenshot every page in both themes; deploy; commit and push.
