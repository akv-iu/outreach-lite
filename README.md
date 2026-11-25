# Outreach Lite — v0.1
Personal networking only. Tsenta remains your application tool. No hosted service or model API key. This milestone deliberately uses manual approval, JSON import and manual email status updates. It does not send Gmail, run automated LinkedIn searches, verify addresses or spend paid contact credits.

## Start on Windows
1. Install Node.js 22.13+ (prefer a current LTS) and sign into your existing Codex CLI separately (`codex login`).
2. Open PowerShell in this folder and run `npm start`. SQLite is built into Node; there are no npm dependencies. Open http://127.0.0.1:4317.
3. Open `chrome://extensions`, enable Developer mode, choose Load unpacked and select the `extension` directory. Pin Outreach Lite.
4. On a chosen job, highlight the description before clicking the extension (or paste it), edit title/company, then click Open networking dashboard and Save opportunity. No background capture. Chrome restricted pages may require manual entry.
5. Choose Copy AI research prompt and paste into an authenticated Claude Code or Codex session; use permitted public search tools. Alternatively save the prompt to this folder and run in PowerShell:

```powershell
Get-Content -Raw .\research-prompt.txt | codex exec --sandbox read-only --skip-git-repo-check --output-schema .\research-schema.json -o .\research-result.json -
```

This uses the CLI's existing login; remove any API-key overrides if you intend to use your subscription. Check `codex exec --help` on your installed version. Search availability depends on account/client configuration; configure permitted public search in Codex if needed. Do not grant the research session email-send tools or broad filesystem permissions. If the output is empty, don't make up contacts. Copy the resulting JSON into the dashboard and import. The CLI is not installed in the build/test environment, so live research is not tested here.

6. Review contact source links. Store up to three known corporate address samples per domain in the pattern cache. This is manually entered, not provider-verified; a naming pattern does not establish mailbox ownership or deliverability. Add reviewed work addresses and drafts to contact records. Send manually if desired, then mark Sent. Mark responses/bounces manually; the dashboard calculates a seven-day follow-up due date and provides a short copyable follow-up. No automatic sending.

## Next build milestones (in order)
- Validate public contact discovery on 3 selected jobs: source accuracy, employment, business unit, activity evidence, latency. Add one-click local CLI execution only after live validation; use read-only research sessions and schema validation.
- Implement a small email-pattern helper with cached samples, per-domain max 3 discovery lookups, provenance, explicit predicted vs verified status, and no auto-send to guessed mailboxes. Only add Hunter/Apollo if useful and configured. Prefer confirmed professional addresses.
- Gmail OAuth with a local callback and secure credential storage. Use message/thread IDs for sent/replied/bounced status; sync on dashboard load and button click. Add manual approval, resume attachment, one follow-up in original thread, suppression of bounced/declined/replied contacts, deduplication across campaigns. No background infrastructure. Existing ChatGPT Gmail connection does not transfer to this app.
- Outreach draft generation using the existing subscription CLI. Under 200 words; direct reason for outreach, concrete fit, confident call to action. No 'if you are not the right recruiter'. LinkedIn connection notes under 300 characters; manual sending only.

## Local data
`data/outreach.sqlite` stays on your machine. Back it up if needed. Do not commit contact data, tokens, resumes or research results. The server binds to localhost and requires same-origin JSON mutations. Intended for a single-user trusted local machine; not designed for public hosting. Extension only uses the active tab on explicit user action. No personal resume is bundled.
