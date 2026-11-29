# Outreach Lite v0.2

A personal networking tool. Tsenta still handles job applications.

1. You click the extension on a job page.
2. A Claude Code cloud routine finds recruiters and engineers and writes two emails.
3. You approve the company's email format, review the people, and click **Approve & send**. Emails go out from your Gmail.
4. Follow-up drafts show up in the dashboard 7 days later.

Nothing sends without your click.

- **Dashboard:** https://outreach-lite.akshayviswanathgrad.workers.dev (Cloudflare Worker + D1)
- **Routine instructions:** [research/INSTRUCTIONS.md](research/INSTRUCTIONS.md)
- **Design:** [docs/superpowers/specs/2026-11-29-autonomous-outreach-design.md](docs/superpowers/specs/2026-11-29-autonomous-outreach-design.md)

## Commands

- `npm test`: unit tests for the pure helpers (`src/lib.js`)
- `npm run deploy`: deploy the Worker and the dashboard
- `npm run db`: create the tables, if they don't exist yet

## One-time setup

1. **Cloudflare:** run `npx wrangler login`. The D1 database `outreach-lite` is already in `wrangler.jsonc`. Run `npm run db`, then `npm run deploy`.
2. **Google Cloud:**
   - Enable the Gmail API.
   - Set up the OAuth consent screen: External, Testing, yourself as a test user.
   - Add the scopes `openid`, `email`, `gmail.send` and `gmail.metadata`.
   - Create a Web client with redirect URI `<APP_URL>/auth/callback`.
   - The client ID goes in `wrangler.jsonc`.
3. **Worker secrets** (`npx wrangler secret put <NAME> --name outreach-lite`): `GOOGLE_CLIENT_SECRET`, `OWNER_EMAIL` (the Gmail you send from), `SESSION_KEY` (random), `AGENT_TOKEN` (random), `ROUTINE_FIRE_URL`, `ROUTINE_TOKEN`.
4. **Claude cloud environment** (claude.ai/code → Default environment):
   - Network access: Limited, with these Allowed domains:
     - `*.hunter.io`
     - `outreach-lite.akshayviswanathgrad.workers.dev`
   - Network secret for `api.hunter.io`: header `X-API-KEY`, value your Hunter key.
   - Network secret for `outreach-lite.akshayviswanathgrad.workers.dev`: header `Authorization`, prefix `Bearer `, value the same `AGENT_TOKEN`.
5. **Routine** (claude.ai/code/routines):
   - Repo: `akv-iu/outreach-lite`.
   - Prompt: "Read research/INSTRUCTIONS.md in this repo and follow it. The job id is in the routine-fire-payload block."
   - Add an **API trigger**. Its URL and token become the `ROUTINE_FIRE_URL` and `ROUTINE_TOKEN` secrets.
6. **Extension:**
   - Open `chrome://extensions` and turn on Developer mode.
   - Click **Load unpacked** and pick the `extension` folder.
   - `APP_URL` is at the top of `extension/popup.js`.
   - It reads the schema.org JobPosting data most job sites publish (Workday, Lever, Ashby, iCIMS…), then falls back to the page title and text. For sites it can't read, use **Add a job by hand** on the dashboard home page.
7. **Sign in:** open the dashboard and sign in with Google. Fill in the **Profile** page (resume PDF, GitHub, LinkedIn, notes).

## Notes

- Google makes you sign in again about every 7 days while the app is in Testing status.
- Replies and bounces are checked when you open the dashboard, up to 40 threads at a time.
- A bounce is detected only if Gmail puts it in the same thread as your email. Otherwise, set the status by hand.
- Contacts, the resume and tokens live in D1 and Worker secrets. Don't commit them.
