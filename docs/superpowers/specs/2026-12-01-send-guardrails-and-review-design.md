# Send guardrails and daily review

**Why.** On Nov 29 to Dec 1, 28 of the 102 emails sent bounced (27%). The causes:
- 20 came from one company that uses several address formats (Virtusa: only 5 of 10 Hunter addresses matched the approved format).
- 7 were people who had left (disabled or rejected mailboxes).
- 1 was missed by the app, because Gmail put that bounce in its own thread.

None of the bounces were spam blocks, and no one has replied yet. Google-hosted companies bounce within a minute; Microsoft 365 companies take 8 to 29 minutes. The goal is to protect the Gmail account without a daily cap, and to have Claude review the results every day and suggest fixes, so Akshay doesn't have to dig through Gmail and the database himself.

**Goals:** catch every bounce; never mass-build addresses from a weak format; test each company's format before sending the rest; send in the background; a daily review that only suggests.
**Non-goals:** a daily cap, a whole-account stop, the review applying anything itself, verifying every address with Hunter (too costly on the free plan).

## Approaches
1. **Browser loop with waits.** The tab must stay open for up to 30 minutes. Rejected.
2. **Server queue on a 1-minute Cloudflare cron.** Chosen: free, survives closing the tab, and checks bounces between sends.
3. **Verify every built address with Hunter.** 0.5 credit each, so about 3 jobs a month on the free plan. Left as an optional manual step later.

## Design
- **Queue.** "Approve & send" marks people Queued. Every minute the Worker:
  1. Reads new inbox messages through Gmail's history list. A message in a sent thread, or a bounce notice whose `X-Failed-Recipients` names a sent address, marks it Bounced; mail from a contact marks it Replied.
  2. Sends up to 3 queued emails.
  - A Stop button puts the job's queue back to New.
- **Order and test batch per company (by email domain).**
  - Hunter-found and typed addresses go first.
  - Built addresses: the first 3 since the format was last approved are a test. The rest wait 5 minutes (Google-hosted) or 30 minutes (Microsoft 365 or other) after the third one. The provider comes from the domain's MX record and is cached.
- **Stop rule.** 2 bounces at a domain since its last Resume pause that domain. The job page shows the reason and a Resume button.
- **Weak format.** On approval, the format is compared with the real addresses in the cached Hunter answer. With 3 or more addresses and under 80% matching, the API answers 409 and the page asks for confirmation. Without Hunter data, the format counts as unconfirmed but is allowed; the test batch still applies.
- **Research.** Include a person only with evidence of a current role (LinkedIn "Present", recent activity).
- **Daily review (suggest only).**
  - A scheduled routine reads `GET /api/agent/report`: per domain and job, the provider, format strength, sent, bounced, replied, paused; reply rate by kind; Hunter credits; open suggestions.
  - It posts up to 5 suggestions to `POST /api/agent/suggestions`. Each has a title, evidence, a recommendation, and optionally one action from a fixed menu: pause or resume a domain, re-run research, stop a job's queue.
  - Home lists open suggestions with Apply and Dismiss. Nothing is applied without a click.

## Constraints
- Workers free plan: 10 ms CPU and 50 outside requests per run, so at most 3 sends a minute.
- The Gmail metadata scope gives no search and no message bodies, so the history list plus headers are used.
- Free Hunter credits.

## Calls I made
The 5 and 30 minute waits, the 2-bounce threshold, the 80% format threshold, 3 sends a minute, and the review at 8:00 Mountain time.
