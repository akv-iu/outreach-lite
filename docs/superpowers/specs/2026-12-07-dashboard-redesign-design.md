# Dashboard redesign: sidebar, Today board, light and dark

## Why
The dashboard works but feels like generic tables and lists. Things that need Akshay (a reply, formats to approve, jobs ready to send) are spread over four pages and buried under finished jobs. He wants it to feel like a tool he opens every day because it tells him what to do next.

## Goals
- Open the app and see, in one screen, what needs him and what's moving.
- A reply is the first thing he sees.
- Navigation from a sidebar, used most at the top.
- Light and dark mode, with a toggle.
- Nothing that reads as AI-generated design: no status dots, glow, gradients, shadowed cards, emoji or rounded pills everywhere.

## Non-goals
- No change to what the app does (sending, research, review, leads all stay as they are).
- No framework or build step. The dashboard stays plain HTML, CSS and JavaScript.

## Approaches
1. **Restyle everything with shared colour tokens and add a Today board (picked).** One set of colour variables with a light and a dark value; every page uses them. New sidebar and Today page; other pages keep their structure and pick up the new look.
2. A full rebuild in a framework (React plus a component library). More polish options, but a build step and a rewrite of 600 lines for no new behaviour.
3. Only the new Today page, old style elsewhere. Fastest, but switching pages would feel like two different apps.

## The design (from the approved mockup)
- **Sidebar:** Today, All jobs, Leads; a gap; Review, Stats, Profile. Each shows its count. The theme toggle sits at the bottom. On a phone the sidebar becomes a top bar.
- **Today:** the date and one line ("4 jobs need you. About 10 minutes."). Replies on their own line at the top with Open the reply. Then four columns:
  - **Needs you:** approve format, ready to send, follow-ups due, research failed or found nobody. Each row has the company, one line of state, and the action as a link.
  - **In progress:** researching and sending (builder's call: the mockup said Sending; researching jobs belong here too, since they don't need him).
  - **Waiting:** emailed, no reply yet. Shows 3, then "N more" linking to All jobs.
  - **Replied.**
- **All jobs:** today's jobs list, with Add a job.
- **Light and dark:** follows the computer's setting until he picks one with the toggle; the choice is remembered in the browser. One accent colour (burnt orange in light, amber in dark) used only for things that need action.
- **Font:** Geist, loaded from Google Fonts (builder's call; simplest for a personal app).
- **Job page:** the next action (approve format, or approve and queue) and the people come before the email editor. The editor is folded until opened.

## Constraints
- Same Cloudflare Worker; at most one small API addition (Today needs reply details: who replied and the Gmail thread to open).
- Keyboard focus, contrast and labels must work in both themes.

## Left to the builder
Exact spacing, the toggle's look, empty states ("Nothing needs you right now").
