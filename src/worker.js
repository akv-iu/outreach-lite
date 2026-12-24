// Outreach Lite Worker: static dashboard is served from public/ by Cloudflare; everything else lands here.
import { HttpError, loginUrl, exchangeCode, accessToken, gmailSend, gmailReply, gmailThread, gmailHeaders,
  gmailProfile, gmailHistory, gmailMessageMeta, missingScopes } from './google.js';
import { clean, httpUrl, isEmail, isDomain, isValidPattern, emailFromPattern, validateResults, validateLeads, validatePeople, validatePosts, TEMPLATE_FIELDS, EXIT_FOLLOWUP,
  fillTemplate, applyHook, hookProblem, hasPlaceholder, buildMime, classifyThread, providerFromMx, formatStrength, isAutoReply,
  isDelayNotice, formatEvidence, nameIsUncertain, addressClass, personKeys, linkedinProfile, validateOpportunity, OPP_STATES } from './lib.js';

const enc = new TextEncoder();
const json = (status, value, headers = {}) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
});
const fail = (status, msg) => { throw new HttpError(status, msg); };
const cookies = req => Object.fromEntries((req.headers.get('cookie') || '').split(/;\s*/).filter(Boolean)
  .map(c => [c.slice(0, c.indexOf('=')), c.slice(c.indexOf('=') + 1)]));

async function hmac(env, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.SESSION_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msg)))].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function signedIn(env, req) {
  const [exp, sig] = (cookies(req).s || '').split('.');
  return Number(exp) > Date.now() && sig === await hmac(env, exp);
}

// Route table: [method, regex, handler]. `:id` captures digits.
const routes = [];
const on = (method, path, fn) => routes.push([method, new RegExp('^' + path.replace(/:id/g, '(\\d+)') + '$'), fn]);

on('GET', '/auth/login', ({ env }) => {
  const state = crypto.randomUUID();
  return new Response(null, { status: 302, headers: {
    Location: loginUrl(env, state),
    'Set-Cookie': `st=${state}; Path=/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
  } });
});

on('GET', '/auth/callback', async ({ env, req, url }) => {
  if (!url.searchParams.get('code') || url.searchParams.get('state') !== cookies(req).st) fail(400, 'Login expired, try again from /auth/login');
  const t = await exchangeCode(env, url.searchParams.get('code'));
  if (!t.email || t.email.toLowerCase() !== env.OWNER_EMAIL.trim().toLowerCase()) fail(403, 'This Google account is not allowed');
  if (!t.refresh_token) fail(400, 'Google sent no refresh token. Remove the app at myaccount.google.com/permissions and sign in again');
  await env.DB.prepare(`INSERT INTO auth(id,email,refresh_token,access_token,expires_at,scopes) VALUES(1,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET email=excluded.email, refresh_token=excluded.refresh_token, access_token=excluded.access_token, expires_at=excluded.expires_at, scopes=excluded.scopes`)
    .bind(t.email, t.refresh_token, t.access_token, Date.now() + t.expires_in * 1000, t.scope).run();
  const exp = String(Date.now() + 7 * 86400000);
  const h = new Headers({ Location: '/' });
  h.append('Set-Cookie', `s=${exp}.${await hmac(env, exp)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800`);
  h.append('Set-Cookie', 'st=; Path=/auth; Max-Age=0');
  return new Response(null, { status: 302, headers: h });
});

// missing is empty until Google has told us the granted scopes (at sign-in or the next token refresh).
on('GET', '/api/me', async ({ env }) => {
  const a = await env.DB.prepare('SELECT email, scopes FROM auth WHERE id=1').first();
  return json(200, { email: a?.email || '', missing: a?.scopes ? missingScopes(a.scopes) : [] });
});

// ---------- jobs, patterns, profile ----------
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const ok = () => json(200, { ok: true });
const STATUSES = ['New', 'Sent', 'Replied', 'Bounced', 'Closed'];
const getJob = async (env, id) => (await q(env, 'SELECT * FROM jobs WHERE id=?', id).first()) || fail(404, 'Unknown job');

// Secrets are often pasted with a trailing newline or (from PowerShell) a BOM; trim() strips both.
const secret = v => String(v ?? '').trim();

// Starts the Claude routine with a payload: `job_id=N` (research one job) or `review` (daily review). Returns the session URL.
async function startRoutine(env, text) {
  const kind = text.split(/[\s=]/)[0];
  try {
    const session = await fireRoutineText(env, text);
    await logRun(env, kind, '');
    return session;
  } catch (e) { await logRun(env, kind, e.message || 'failed'); throw e; }
}
const logRun = (env, kind, error) => q(env, 'INSERT INTO runs(kind, at, ok, error) VALUES(?,?,?,?)', kind, nowIso(), error ? 0 : 1, error).run().catch(() => {});
async function fireRoutineText(env, text) {
  const url = secret(env.ROUTINE_FIRE_URL), token = secret(env.ROUTINE_TOKEN);
  if (!url || !token) fail(500, 'Routine not configured');
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'experimental-cc-routine-2026-04-01', 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) fail(502, 'Routine fire failed: ' + (d.error?.message || r.status));
  return d.claude_code_session_url || '';
}

async function fireRoutine(env, id) {
  try {
    const session = await startRoutine(env, `job_id=${id}`);
    const now = nowIso();
    return q(env, `UPDATE jobs SET status='researching', error='', session_url=?, research_at=?,
      progress='Waiting for the research run to start', progress_at=? WHERE id=?`, session, now, now, id).run();
  } catch (e) {
    return q(env, "UPDATE jobs SET status='failed', error=? WHERE id=?", e.message, id).run();
  }
}

async function startReview(env) {
  const session = await startRoutine(env, 'review');
  await q(env, 'UPDATE auth SET review_url=?, review_at=? WHERE id=1', session, new Date().toISOString()).run();
  return session;
}

// Format vs the real addresses in the cached Hunter answers for this domain (any department filter).
function strengthFromRows(rows, domain, pattern) {
  const seen = new Map();
  for (const r of rows) if (r.key.startsWith(domain + '|')) for (const e of JSON.parse(r.body).data?.emails || []) seen.set(e.value, e);
  return formatStrength(pattern, domain, [...seen.values()]);
}
async function strengthFor(env, domain, pattern) {
  const { results } = await q(env, 'SELECT key, body FROM hunter_cache WHERE key LIKE ?', domain + '|%').all();
  return strengthFromRows(results, domain, pattern);
}

// Fill addresses for every unsent contact at this domain, once its pattern is approved.
// What the app knows about built addresses at a company: how well real addresses back the format,
// the one Hunter check of it, and whether the mail server accepts every address (then a wrong address can still bounce later).
async function addressContext(env, domain) {
  const p = await q(env, 'SELECT * FROM patterns WHERE domain=?', domain).first();
  const { results } = await q(env, 'SELECT key, body FROM hunter_cache WHERE key LIKE ?', domain + '|%').all();
  const acceptAll = results.some(r => JSON.parse(r.body).data?.accept_all === true);
  if (!p) return { evidence: 'none', check: '', acceptAll };
  const research = p.sample ? { matched: p.matched, total: p.sample } : null;
  return { evidence: formatEvidence(strengthFromRows(results, domain, p.pattern), research),
    check: p.check_pattern === p.pattern ? p.check_result : '', acceptAll };
}
async function labelContacts(env, contacts) {
  const ctx = new Map();
  for (const d of new Set(contacts.filter(c => c.email).map(c => domainOf(c.email)))) ctx.set(d, await addressContext(env, d));
  for (const c of contacts) c.address = addressClass(c, { ...ctx.get(domainOf(c.email)), bouncedBefore: !!c.bounced_before });
  return contacts;
}
// One person across jobs and People. A LinkedIn profile or email match with someone already contacted blocks the send;
// a name + company match only flags it (two people can share a name). Do-not-contact keys block everywhere.
const nameKey = c => 'name:' + `${String(c.name).trim()}|${String(c.employer).trim()}`.toLowerCase();
async function markIdentities(env, contacts) {
  if (!contacts.length) return contacts;
  const [dnc, others, people] = await Promise.all([
    env.DB.prepare('SELECT key, reason FROM do_not_contact').all(),
    env.DB.prepare("SELECT id, job_id, name, employer, source, email FROM contacts WHERE status!='New'").all(),
    env.DB.prepare('SELECT linkedin_url, status FROM people').all()]);
  const block = new Map(dnc.results.map(r => [r.key, r.reason || 'Do not contact']));
  const strong = new Map(), names = new Map(), inPeople = new Map(people.results.map(p => [personKeys(p)[0], p.status]));
  for (const o of others.results) {
    for (const k of personKeys(o)) if (!k.startsWith('name:')) strong.set(k, o);
    names.set(nameKey(o), o);
  }
  for (const c of contacts) {
    const keys = personKeys(c), other = o => o && o.id !== c.id ? o : null;
    const hit = keys.map(k => other(strong.get(k))).find(Boolean);
    if (hit) { c.suppressed = 1; c.elsewhere = `Already contacted on job ${hit.job_id}`; }
    else if (other(names.get(nameKey(c)))) c.maybe_same = `Maybe the same person you contacted on job ${names.get(nameKey(c)).job_id}`;
    c.dnc = keys.map(k => block.get(k)).find(Boolean) || '';
    const li = keys.find(k => k.startsWith('li:'));
    if (li && inPeople.has(li)) c.in_people = inPeople.get(li);
  }
  return contacts;
}

const BOUNCED_BEFORE = "EXISTS(SELECT 1 FROM contacts o WHERE o.email=c.email AND o.id!=c.id AND o.status='Bounced') AS bounced_before";

// One Hunter check per format (half a credit), on the first address it builds for a name it maps cleanly.
// Skipped when the company accepts all mail (Hunter can't tell, but still charges) or there's no key.
async function checkFormat(env, domain, pattern, jobId) {
  const p = await q(env, 'SELECT check_pattern, check_result, check_email FROM patterns WHERE domain=?', domain).first();
  if (p?.check_pattern === pattern) return { result: p.check_result, email: p.check_email };
  if ((await addressContext(env, domain)).acceptAll) return { result: '' };
  const key = await hunterKey(env);
  if (!key) return { result: '' };
  const { results } = await q(env, `SELECT c.name FROM contacts c JOIN jobs j ON j.id=c.job_id WHERE (j.domain=? OR j.id=?)
    AND c.status='New' AND c.email_origin NOT IN ('found','manual','published') ORDER BY c.job_id=? DESC, c.id`, domain, jobId, jobId).all();
  const email = results.filter(c => !nameIsUncertain(c.name)).map(c => emailFromPattern(c.name, pattern, domain)).find(Boolean);
  if (!email) return { result: '' };
  const r = await hunterGet(key, 'email-verifier?email=' + encodeURIComponent(email));
  const result = r.ok ? String((await r.json()).data?.status || 'unknown') : 'unknown'; // errors cost nothing; not retried for this format
  await q(env, `INSERT INTO patterns(domain,pattern,check_pattern,check_email,check_result,checked_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(domain) DO UPDATE SET check_pattern=excluded.check_pattern, check_email=excluded.check_email,
    check_result=excluded.check_result, checked_at=excluded.checked_at`, domain, pattern, pattern, email, result, nowIso()).run();
  return { result, email };
}

async function fillEmails(env, domain) {
  const p = await q(env, 'SELECT pattern FROM patterns WHERE domain=? AND approved_at IS NOT NULL', domain).first();
  if (!p) return;
  const { results } = await q(env, `SELECT c.id, c.name, c.email FROM contacts c JOIN jobs j ON j.id=c.job_id
    WHERE j.domain=? AND c.status IN ('New','Queued') AND c.email_origin NOT IN ('found','manual','published')`, domain).all();
  // An address that changes goes back to New, so a queued email never goes out with the old (possibly wrong) format.
  const changed = results.map(c => ({ ...c, next: emailFromPattern(c.name, p.pattern, domain) })).filter(c => c.next !== c.email);
  if (!changed.length) return;
  await env.DB.batch(changed.map(c => q(env, `UPDATE contacts SET email=?, email_origin=?, pattern=?, status='New'
    WHERE id=? AND status IN ('New','Queued')`, c.next, c.next ? 'pattern' : '', c.next ? p.pattern : '', c.id)));
}

// One pass over contacts for the counts and one over replies (D1 bills rows looked at; this list reloads every 30 s).
on('GET', '/api/jobs', async ({ env }) => json(200, (await env.DB.prepare(`SELECT j.id, title, company, j.status, error, created_at, research_at, progress, progress_at, fit,
  COALESCE(k.contacts, 0) AS contacts, COALESCE(k.sent, 0) AS sent, COALESCE(k.replied, 0) AS replied,
  COALESCE(k.queued, 0) AS queued, COALESCE(k.ready_to_send, 0) AS ready_to_send, r.reply, COALESCE(p.pattern, '') != '' AS has_format
  FROM jobs j
  LEFT JOIN patterns p ON p.domain=j.domain AND j.domain != ''
  LEFT JOIN (SELECT job_id, COUNT(*) AS contacts, SUM(status NOT IN ('New','Queued')) AS sent, SUM(status='Replied') AS replied,
    SUM(status='Queued') AS queued, SUM(status='New' AND email!='') AS ready_to_send FROM contacts GROUP BY job_id) k ON k.job_id=j.id
  LEFT JOIN (SELECT job_id, json_object('name', name, 'kind', kind, 'thread', gmail_thread_id, 'at', COALESCE(checked_at, sent_at)) AS reply,
    MAX(COALESCE(checked_at, sent_at)) FROM contacts WHERE status='Replied' GROUP BY job_id) r ON r.job_id=j.id -- SQLite takes the bare columns from the latest reply
  ORDER BY j.id DESC`).all()).results.map(j => ({ ...j, reply: j.reply ? JSON.parse(j.reply) : null, stage: jobStage(j) }))));

// Where a job stands, for the badge in the jobs list.
function jobStage(j) {
  if (j.status === 'failed') return 'Research failed';
  if (j.status === 'researching') return 'Researching';
  if (j.queued) return 'Sending';
  if (j.replied) return 'Replied';
  if (j.sent) return 'Emailed';
  if (!j.contacts) return 'No people found';
  if (j.ready_to_send) return 'Ready to send';
  // People but no address for anyone and no format to build one from: nothing can be sent until an address is added by hand.
  return j.has_format ? 'Approve format' : 'No sendable addresses';
}

on('POST', '/api/jobs', async ({ env, body }) => {
  const title = clean(body.title, 300), company = clean(body.company, 200);
  if (!title || !company) fail(400, 'Title and company required');
  // The same posting saved twice doubles the people and the research. Ask first; `force` saves it anyway.
  if (!body.force) {
    const since = new Date(Date.now() - 7 * 86400000).toISOString().replace('T', ' ').slice(0, 19);
    const dup = await q(env, 'SELECT id FROM jobs WHERE lower(trim(company))=lower(?) AND lower(trim(title))=lower(?) AND created_at >= ? ORDER BY id DESC',
      company, title, since).first();
    if (dup) fail(409, `This job is already saved (job #${dup.id}, in the last 7 days). Save it again anyway?`);
  }
  const r = await q(env, 'INSERT INTO jobs(title,company,url,description,page_text) VALUES(?,?,?,?,?)',
    title, company, httpUrl(body.url), clean(body.description, 30000), clean(body.page_text, 30000)).run();
  const id = r.meta.last_row_id;
  await fireRoutine(env, id);
  return json(201, { id });
});

on('GET', '/api/jobs/:id', async ({ env, id }) => {
  const { page_text, ...job } = await getJob(env, id);
  job.opportunity_id = (await q(env, 'SELECT id FROM opportunities WHERE job_id=?', id).first())?.id ?? null;
  const pattern = job.domain ? await q(env, 'SELECT * FROM patterns WHERE domain=?', job.domain).first() : null;
  const { results: contacts } = await q(env, `SELECT c.*, (c.email!='' AND EXISTS(SELECT 1 FROM contacts o
    WHERE o.email=c.email AND o.id!=c.id AND o.status!='New')) AS suppressed, ${BOUNCED_BEFORE}
    FROM contacts c WHERE c.job_id=? ORDER BY c.kind, c.rank IS NULL, c.rank DESC, c.id`, id).all();
  await labelContacts(env, contacts);
  await markIdentities(env, contacts);
  const queuedDomains = [...new Set(contacts.filter(c => c.status === 'Queued').map(c => domainOf(c.email)))];
  const queue = [...(await domainStates(env, queuedDomains)).values()];
  const tick_error = (await env.DB.prepare('SELECT tick_error FROM auth WHERE id=1').first())?.tick_error || '';
  // Not accepted yet: show the address each person would get, so the format is easy to judge.
  if (pattern && !pattern.approved_at) for (const c of contacts) if (!c.email) c.preview = emailFromPattern(c.name, pattern.pattern, job.domain) || '';
  for (const c of contacts) {
    c.linkedin_note = fillTemplate(job[`${c.kind}_linkedin`], c.name);
    c.linkedin_url = /^https:\/\/([a-z]+\.)?linkedin\.com\/in\//i.test(c.source) ? c.source
      : 'https://www.linkedin.com/search/results/people/?keywords=' + encodeURIComponent(`${c.name} ${c.employer}`);
  }
  return json(200, { job, pattern, contacts, queue, tick_error });
});

// Approve & send: people go into the background queue (see tick). Templates are checked now so errors show up front.
on('POST', '/api/jobs/:id/queue', async ({ env, id, body }) => {
  const job = await getJob(env, id);
  const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Number.isInteger);
  if (!ids.length) fail(400, 'Pick at least one person');
  const { results: picked } = await q(env, `SELECT c.id, c.kind, c.name, c.employer, c.source, c.email, c.email_origin, c.status, ${BOUNCED_BEFORE}
    FROM contacts c WHERE c.job_id=? AND c.id IN (${ids.map(() => '?').join(',')})`, id, ...ids).all();
  // Weak or unsure built addresses go only when ticked one by one (the page sends unsure_ok then); a bounced address never.
  // Nor anyone already contacted on another job (same profile or email), or marked do-not-contact.
  await markIdentities(env, await labelContacts(env, picked));
  const results = picked.filter(c => c.address !== 'bounced' && !c.suppressed && !c.dnc && (body.unsure_ok === true || !['weak', 'unsure'].includes(c.address)));
  for (const c of results) { filled(job, c, 'subject'); filled(job, c, 'body'); }
  const runs = await env.DB.batch(results.map(c => q(env, `UPDATE contacts SET status='Queued', send_error='' WHERE id=? AND status='New' AND email!=''
    AND NOT EXISTS(SELECT 1 FROM contacts o WHERE o.email=contacts.email AND o.id!=contacts.id AND o.status!='New')`, c.id)));
  return json(200, { queued: runs.reduce((n, r) => n + r.meta.changes, 0) });
});

const stopQueue = (env, jobId) => q(env, "UPDATE contacts SET status='New' WHERE job_id=? AND status='Queued'", jobId).run();
const resumeDomain = (env, domain) => q(env, `INSERT INTO domains(domain,resumed_at) VALUES(?,?)
  ON CONFLICT(domain) DO UPDATE SET resumed_at=excluded.resumed_at`, domain, nowIso()).run();

on('POST', '/api/jobs/:id/stop', async ({ env, id }) => { await stopQueue(env, id); return ok(); });

on('POST', '/api/domains/resume', async ({ env, body }) => {
  const domain = clean(body.domain, 200).toLowerCase();
  if (!isDomain(domain)) fail(400, 'Bad domain');
  await resumeDomain(env, domain);
  return ok();
});

// ---------- daily review: a Claude run reads /api/agent/report and posts suggestions; only Apply changes anything ----------
const SUGGESTION_ACTIONS = ['resume_domain', 'stop_queue', 'rerun_research'];
const REVIEW_CRON = '0 15 * * *', LEADS_CRON = '0 10 * * *', WEEKLY_CRON = '0 18 * * SUN'; // must match wrangler.jsonc. Cloudflare runs crons in UTC, so these are 8:00 and 3:00 daily and Sunday 11:00
// Mountain Standard Time, an hour later (9:00, 4:00, 12:00) during daylight time. ponytail: no DST shifting; add a second cron pair if the hour matters.

on('POST', '/api/review', async ({ env }) => json(200, { ok: true, review_url: await startReview(env) }));
// How sending is going: everything ever sent, grouped a few ways for the Stats page.
// Interviews, meetings, positive replies and referrals: the outcome that counts, per 100 unique people emailed.
const GOOD_REPLIES = "'positive','referral','meeting','interview'";
on('GET', '/api/stats', async ({ env }) => {
  const SUMS = "COUNT(*) AS sent, SUM(c.status='Bounced') AS bounced, SUM(c.status='Replied') AS replied";
  const FROM = 'FROM contacts c JOIN jobs j ON j.id=c.job_id WHERE c.sent_at IS NOT NULL';
  const group = key => q(env, `SELECT ${key} AS key, ${SUMS} ${FROM} GROUP BY key ORDER BY key`);
  const [totals, queued, daily, by_origin, by_kind, by_source, companies, linkedin, reply_types, by_format, runs, opps] = await env.DB.batch([
    q(env, `SELECT ${SUMS}, COUNT(c.followed_up_at) AS followed_up, COUNT(DISTINCT lower(c.email)) AS unique_people,
      COUNT(DISTINCT CASE WHEN c.reply_type IN (${GOOD_REPLIES}) THEN lower(c.email) END) AS good_outcomes ${FROM}`),
    q(env, "SELECT COUNT(*) AS n FROM contacts WHERE status='Queued'"),
    q(env, `SELECT substr(c.sent_at,1,10) AS day, ${SUMS} ${FROM} AND c.sent_at > date('now','-30 days') GROUP BY day ORDER BY day`),
    group('c.email_origin'), group('c.kind'), group("CASE WHEN j.lead_id IS NULL THEN 'Your jobs' ELSE 'Leads' END"),
    q(env, `SELECT j.id AS job_id, j.company, ${SUMS} ${FROM} GROUP BY j.id ORDER BY sent DESC, j.id LIMIT 30`),
    q(env, "SELECT COUNT(*) AS sent, COALESCE(SUM(linkedin='accepted'),0) AS accepted FROM contacts WHERE linkedin!=''"),
    q(env, "SELECT reply_type AS key, COUNT(*) AS n FROM contacts WHERE reply_type!='' GROUP BY reply_type ORDER BY reply_type"),
    q(env, `SELECT COALESCE(NULLIF(c.pattern,''), p.pattern, '?') || '@' || j.domain AS key, ${SUMS} ${FROM.replace('WHERE', "LEFT JOIN patterns p ON p.domain=j.domain WHERE c.email_origin='pattern' AND")}
      GROUP BY key ORDER BY bounced DESC, sent DESC LIMIT 15`),
    q(env, "SELECT kind, COUNT(*) AS started, SUM(ok=0) AS failed FROM runs WHERE at > ? GROUP BY kind ORDER BY kind", new Date(Date.now() - 30 * 864e5).toISOString()),
    q(env, "SELECT state AS key, COUNT(*) AS n, COUNT(job_id) AS with_people FROM opportunities GROUP BY state ORDER BY state"),
  ]);
  const t = totals.results[0];
  return json(200, {
    totals: { sent: t.sent, unique_people: t.unique_people, good_outcomes: t.good_outcomes,
      per_100: t.unique_people ? Math.round(1000 * t.good_outcomes / t.unique_people) / 10 : 0, bounced: t.bounced || 0, replied: t.replied || 0, followed_up: t.followed_up, queued: queued.results[0].n,
      linkedin_sent: linkedin.results[0].sent, linkedin_accepted: linkedin.results[0].accepted },
    reply_types: reply_types.results, by_format: by_format.results, runs: runs.results, opportunities: opps.results,
    daily: daily.results, by_origin: by_origin.results, by_kind: by_kind.results, by_source: by_source.results, companies: companies.results,
  });
});

on('GET', '/api/review', async ({ env }) => json(200, (await env.DB.prepare('SELECT review_url, review_at, review_summary, fixes_pr_url FROM auth WHERE id=1').first()) || {}));

on('GET', '/api/suggestions', async ({ env }) => json(200, (await env.DB.prepare(
  "SELECT id, title, detail, action, status, created_at FROM suggestions WHERE status IN ('done','open') ORDER BY status, id").all()).results
  .map(s => ({ ...s, action: s.action ? JSON.parse(s.action) : null }))));

on('POST', '/api/suggestions/:id/apply', async ({ env, id }) => {
  const s = (await q(env, "SELECT action FROM suggestions WHERE id=? AND status='open'", id).first()) || fail(404, 'Suggestion not found');
  const a = s.action ? JSON.parse(s.action) : fail(400, 'This suggestion has nothing to apply');
  if (a.type === 'stop_queue') await stopQueue(env, a.job_id);
  if (a.type === 'resume_domain') await resumeDomain(env, a.domain);
  if (a.type === 'rerun_research') { await getJob(env, a.job_id); await fireRoutine(env, a.job_id); }
  await q(env, "UPDATE suggestions SET status='applied' WHERE id=?", id).run();
  return ok();
});

on('POST', '/api/suggestions/:id/dismiss', async ({ env, id }) => {
  await q(env, "UPDATE suggestions SET status='dismissed' WHERE id=?", id).run();
  return ok();
});

// Delete a job for good: its people and emails go with it, and the lead it came from is dismissed so it doesn't come back.
on('POST', '/api/jobs/:id/delete', async ({ env, id }) => {
  await getJob(env, id);
  await env.DB.batch([q(env, 'DELETE FROM contacts WHERE job_id=?', id), q(env, "UPDATE leads SET job_id=NULL, status='dismissed' WHERE job_id=?", id),
    q(env, 'DELETE FROM jobs WHERE id=?', id)]);
  return ok();
});
// Someone you found yourself. No email: it's built from the domain's format once that's accepted (now, if it already is).
on('POST', '/api/jobs/:id/contacts', async ({ env, id, body }) => {
  const job = await getJob(env, id);
  const name = clean(body.name, 200), email = clean(body.email, 254).toLowerCase();
  if (!name) fail(400, 'Name required');
  if (!['recruiter', 'engineer'].includes(body.kind)) fail(400, 'Pick recruiter or engineer');
  if (email && !isEmail(email)) fail(400, 'Invalid email');
  const r = await q(env, `INSERT INTO contacts(job_id,kind,name,role,employer,source,reason,email,email_origin)
    SELECT ?,?,?,?,?,?,'Added by you',?,? WHERE NOT EXISTS(SELECT 1 FROM contacts WHERE job_id=? AND lower(trim(name))=lower(?))`,
    id, body.kind, name, clean(body.role, 300), job.company, 'added:' + name.toLowerCase(), email, email ? 'manual' : '', id, name).run();
  if (!r.meta.changes) fail(409, `${name} is already on this job`);
  if (!email && job.domain) await fillEmails(env, job.domain);
  return json(201, { id: r.meta.last_row_id });
});

// LinkedIn requests are sent by hand; this only records where each one stands ('' → sent → accepted).
on('POST', '/api/contacts/:id/dnc', async ({ env, id, body }) => {
  const c = (await q(env, 'SELECT * FROM contacts WHERE id=?', id).first()) || fail(404, 'Unknown contact');
  const keys = personKeys(c);
  await env.DB.batch(keys.map(k => body.undo === true ? q(env, 'DELETE FROM do_not_contact WHERE key=?', k)
    : q(env, 'INSERT OR REPLACE INTO do_not_contact(key,reason,created_at) VALUES(?,?,?)', k, clean(body.reason, 300) || 'Marked by you', nowIso())));
  return ok();
});

// What a reply meant, set by you (Gmail stays metadata-only). Unsubscribe also blocks the person everywhere.
const REPLY_TYPES = ['positive', 'negative', 'referral', 'meeting', 'interview', 'unsubscribe'];
on('POST', '/api/contacts/:id/reply', async ({ env, id, body }) => {
  if (body.type !== '' && !REPLY_TYPES.includes(body.type)) fail(400, `type must be one of ${REPLY_TYPES.join(', ')}`);
  const c = (await q(env, 'SELECT * FROM contacts WHERE id=?', id).first()) || fail(404, 'Unknown contact');
  const stmts = [q(env, 'UPDATE contacts SET reply_type=? WHERE id=?', body.type, id)];
  if (body.type === 'unsubscribe') stmts.push(...personKeys(c).map(k =>
    q(env, 'INSERT OR REPLACE INTO do_not_contact(key,reason,created_at) VALUES(?,?,?)', k, 'Asked not to be contacted', nowIso())));
  await env.DB.batch(stmts);
  return ok();
});

on('POST', '/api/contacts/:id/linkedin', async ({ env, id, body }) => {
  if (!['', 'sent', 'accepted'].includes(body.status)) fail(400, 'Unknown LinkedIn status');
  const r = await q(env, 'UPDATE contacts SET linkedin=?, linkedin_at=? WHERE id=?', body.status, body.status ? nowIso() : null, id).run();
  if (!r.meta.changes) fail(404, 'Unknown contact');
  return ok();
});

on('POST', '/api/jobs/:id/retry', async ({ env, id }) => { await getJob(env, id); await fireRoutine(env, id); return ok(); });

// The templates as they were, kept before each save (by you or by a research re-run).
const keepTemplates = (env, id) => q(env, `INSERT INTO template_versions(job_id, fields, at)
  SELECT id, json_object(${TEMPLATE_FIELDS.map(f => `'${f}', ${f}`).join(', ')}), ? FROM jobs WHERE id=? AND (recruiter_body!='' OR engineer_body!='')`, nowIso(), id);
on('POST', '/api/jobs/:id/templates', async ({ env, id, body }) => {
  await getJob(env, id);
  await keepTemplates(env, id).run();
  await q(env, `UPDATE jobs SET ${TEMPLATE_FIELDS.map(f => f + '=?').join(',')} WHERE id=?`, ...TEMPLATE_FIELDS.map(f => clean(body[f], 10000)), id).run();
  return ok();
});

on('POST', '/api/patterns', async ({ env, body }) => {
  const domain = clean(body.domain, 200).toLowerCase(), pattern = clean(body.pattern, 100).toLowerCase();
  if (!isDomain(domain)) fail(400, 'Domain must look like example.com');
  if (!isValidPattern(pattern)) fail(400, 'Format must use {first} {last} {f} {l}, e.g. {first}.{last}');
  await getJob(env, Number(body.job_id));
  // A company that mixes formats makes most built addresses bounce (Virtusa: 20 of 28). Ask before approving one.
  const s = await strengthFor(env, domain, pattern);
  if (!body.force && s.total >= 3 && s.matched / s.total < 0.8) {
    fail(409, `This format matches only ${s.matched} of ${s.total} real addresses Hunter found at ${domain}, so most built addresses would bounce. Approve anyway?`);
  }
  // Research's own count and the conflicts it saw count too (Virtusa: 4 of 10 matched, third-party sites named another format).
  const saved = await q(env, 'SELECT pattern, matched, sample, conflicts FROM patterns WHERE domain=?', domain).first();
  if (!body.force && saved?.pattern === pattern) {
    if (saved.sample >= 3 && saved.matched / saved.sample < 0.8)
      fail(409, `Research found this format fits only ${saved.matched} of ${saved.sample} real addresses at ${domain}, so most built addresses would bounce. Approve anyway?`);
    if (saved.conflicts)
      fail(409, `Research found a source that points to a different format at ${domain}: ${saved.conflicts}. Approve anyway?`);
  }
  const check = await checkFormat(env, domain, pattern, Number(body.job_id));
  if (!body.force && check.result === 'invalid')
    fail(409, `Hunter says ${check.email} doesn't exist, so this format is probably wrong and nothing was built. Approve anyway?`);
  await env.DB.batch([
    q(env, `INSERT INTO patterns(domain,pattern,approved_at,flag) VALUES(?,?,?,'')
      ON CONFLICT(domain) DO UPDATE SET pattern=excluded.pattern, approved_at=excluded.approved_at, flag=''`, domain, pattern, new Date().toISOString()),
    q(env, 'UPDATE jobs SET domain=? WHERE id=?', domain, Number(body.job_id)),
  ]);
  await fillEmails(env, domain);
  return ok();
});

on('POST', '/api/contacts/:id', async ({ env, id, body }) => {
  const c = (await q(env, 'SELECT * FROM contacts WHERE id=?', id).first()) || fail(404, 'Unknown contact');
  const status = body.status ?? c.status;
  if (!STATUSES.includes(status)) fail(400, 'Unknown status');
  let { email, email_origin } = c;
  if (body.email !== undefined) {
    email = clean(body.email, 254).toLowerCase();
    if (email && !isEmail(email)) fail(400, 'Invalid email');
    email_origin = email ? 'manual' : '';
  }
  let { hook } = c;
  if (body.hook !== undefined) {
    hook = clean(body.hook, 1000);
    const job = hook && await getJob(env, c.job_id);
    const why = hook && hookProblem(job[`${c.kind}_body`], hook);
    if (why) fail(400, why);
  }
  await q(env, 'UPDATE contacts SET status=?, email=?, email_origin=?, hook=? WHERE id=?', status, email, email_origin, hook, id).run();
  // A stuck "Sending" that Akshay found in Gmail Sent: give it a sent date so its follow-ups are scheduled.
  if (c.status === 'Sending' && status === 'Sent' && !c.sent_at) {
    const now = new Date();
    await q(env, "UPDATE contacts SET sent_at=?, followup_at=?, send_error='' WHERE id=?", now.toISOString(), new Date(now.getTime() + 7 * 864e5).toISOString(), id).run();
  }
  return ok();
});

const PROFILE_FIELDS = ['github_url', 'linkedin_url', 'notes', 'signature_name', 'location', 'work_auth'];
on('GET', '/api/profile', async ({ env }) => json(200, (await env.DB.prepare(
  `SELECT ${PROFILE_FIELDS.join(',')}, resume_name, resume_b64!='' AS has_resume FROM profile WHERE id=1`).first())
  || { ...Object.fromEntries(PROFILE_FIELDS.map(f => [f, ''])), resume_name: '', has_resume: 0 }));

on('POST', '/api/profile', async ({ env, body }) => {
  const old = (await env.DB.prepare('SELECT resume_name, resume_b64 FROM profile WHERE id=1').first()) || { resume_name: '', resume_b64: '' };
  let { resume_name, resume_b64 } = old;
  if (body.resume_b64) {
    resume_b64 = String(body.resume_b64).replace(/\s/g, '');
    if (resume_b64.length > 1398102 || !/^[A-Za-z0-9+/]+=*$/.test(resume_b64)) fail(400, 'Resume must be a PDF under 1 MB');
    resume_name = clean(body.resume_name, 200) || 'resume.pdf';
  }
  const v = PROFILE_FIELDS.map(f => clean(body[f], 5000));
  await q(env, `INSERT INTO profile(id,${PROFILE_FIELDS.join(',')},resume_name,resume_b64) VALUES(1,${PROFILE_FIELDS.map(() => '?').join(',')},?,?)
    ON CONFLICT(id) DO UPDATE SET ${[...PROFILE_FIELDS, 'resume_name', 'resume_b64'].map(f => `${f}=excluded.${f}`).join(',')}`,
    ...v, resume_name, resume_b64).run();
  return ok();
});

// ---------- Hunter: the key is set from Profile and stays here, so research sessions never see it ----------
const hunterKey = async env => (await env.DB.prepare('SELECT hunter_key FROM profile WHERE id=1').first())?.hunter_key || '';
const hunterGet = (key, path) => fetch('https://api.hunter.io/v2/' + path, { headers: { 'X-API-KEY': key } });
async function hunterAccount(key) {
  const r = await hunterGet(key, 'account');
  if (!r.ok) return { status: r.status };
  const d = (await r.json()).data || {};
  const c = d.requests?.credits || d.requests?.searches || {};
  const used = c.used ?? 0, available = c.available ?? 0;
  return { email: d.email || '', plan: d.plan_name || '', used, available, remaining: c.remaining ?? Math.max(0, available - used), reset_date: d.reset_date || '' };
}

on('GET', '/api/hunter', async ({ env }) => {
  const key = await hunterKey(env);
  if (!key) return json(200, { configured: false });
  const a = await hunterAccount(key);
  return json(200, a.status ? { configured: true, error: `Hunter answered ${a.status}` } : { configured: true, ...a });
});

on('POST', '/api/hunter', async ({ env, body }) => {
  const key = secret(body.key);
  if (!key) fail(400, 'Paste a Hunter API key');
  const a = await hunterAccount(key);
  if (a.status) fail(400, a.status === 401 ? 'Hunter did not accept that key' : `Hunter answered ${a.status}, try again`);
  await q(env, 'INSERT INTO profile(id,hunter_key) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET hunter_key=excluded.hunter_key', key).run();
  return json(200, { configured: true, ...a });
});

// Research asks here instead of calling Hunter itself. One answer per company (and department filter) is kept for
// 30 days, so retries and second jobs at the same company cost no credit. Out of credits → research carries on without.
const SKIP_REASON = { 401: 'Hunter key not accepted', 429: 'Hunter credits used up' };
on('GET', '/api/agent/hunter', async ({ env, url }) => {
  const domain = String(url.searchParams.get('domain') || '').trim().toLowerCase();
  const department = String(url.searchParams.get('department') || '').replace(/[^a-z,]/g, '');
  if (!isDomain(domain)) fail(400, 'Bad domain');
  // Jobs made from startup leads spend Hunter credits only when Akshay clicks Get email format.
  if (await q(env, "SELECT 1 FROM jobs WHERE domain=? AND hunter='later'", domain).first())
    return json(200, { skipped: 'Hunter waits for Akshay to click Get email format' });
  return json(200, await hunterSearch(env, domain, department));
});
async function hunterSearch(env, domain, department) {
  const cacheKey = domain + '|' + department;
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const hit = await q(env, 'SELECT body FROM hunter_cache WHERE key=? AND fetched_at>?', cacheKey, since).first();
  if (hit) return { cached: true, ...JSON.parse(hit.body) };
  const key = await hunterKey(env);
  if (!key) return { skipped: 'No Hunter key saved in Profile' };
  const r = await hunterGet(key, `domain-search?domain=${domain}&limit=10${department ? '&department=' + department : ''}`);
  if (!r.ok) return { skipped: SKIP_REASON[r.status] || `Hunter answered ${r.status}` };
  const text = await r.text();
  await q(env, `INSERT INTO hunter_cache(key,body,fetched_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET body=excluded.body, fetched_at=excluded.fetched_at`, cacheKey, text, nowIso()).run();
  return JSON.parse(text);
}

// Get email format (a lead job): one Hunter search, its format as a suggestion, and its real addresses for people research found.
on('POST', '/api/jobs/:id/hunter', async ({ env, id }) => {
  const job = await getJob(env, id);
  if (!job.domain) fail(400, 'Research has not found the company domain yet');
  await q(env, "UPDATE jobs SET hunter='' WHERE domain=?", job.domain).run();
  const h = await hunterSearch(env, job.domain, '');
  if (h.skipped) fail(400, h.skipped);
  const found = new Map((h.data?.emails || []).filter(e => e.first_name && e.last_name && e.value)
    .map(e => [`${e.first_name} ${e.last_name}`.toLowerCase(), e.value.toLowerCase()]));
  const { results } = await q(env, "SELECT id, name FROM contacts WHERE job_id=? AND status='New' AND email_origin NOT IN ('found','manual')", id).all();
  const stmts = results.filter(c => found.has(c.name.trim().toLowerCase()))
    .map(c => q(env, "UPDATE contacts SET email=?, email_origin='found' WHERE id=?", found.get(c.name.trim().toLowerCase()), c.id));
  let savedPattern = false;
  const named = (h.data?.emails || []).filter(e => e.first_name && e.last_name && e.value);
  const strength = h.data?.pattern ? formatStrength(h.data.pattern, job.domain, named) : null;
  // Same rule as research results: keep a format only when at least 80% of real named addresses fit it (none seen means no proof).
  if (strength && strength.total >= 1 && strength.matched / strength.total >= 0.8) {
    const { matched, total } = strength;
    savedPattern = true;
    stmts.push(q(env, `INSERT INTO patterns(domain,pattern,evidence,matched,sample) VALUES(?,?,?,?,?)
      ON CONFLICT(domain) DO UPDATE SET pattern=excluded.pattern, evidence=excluded.evidence, matched=excluded.matched, sample=excluded.sample
      WHERE patterns.approved_at IS NULL`,
      job.domain, h.data.pattern, `Hunter's most common format for ${job.domain}: ${matched} of ${total} found addresses match`, matched, total));
  }
  if (stmts.length) await env.DB.batch(stmts);
  await fillEmails(env, job.domain);
  return json(200, { ok: true, found: stmts.length - (savedPattern ? 1 : 0), pattern: savedPattern ? h.data.pattern : '' });
});

// ---------- Gmail: send, follow-up, sync ----------
const nowIso = () => new Date().toISOString();
async function sender(env) {
  const a = (await env.DB.prepare('SELECT email FROM auth WHERE id=1').first()) || fail(401, 'Sign in with Google again');
  const p = (await env.DB.prepare('SELECT signature_name, resume_name, resume_b64 FROM profile WHERE id=1').first()) || {};
  return { email: a.email, from: p.signature_name ? `${p.signature_name.replace(/[<>"\r\n]/g, '')} <${a.email}>` : a.email, profile: p };
}
function filled(job, c, field) {
  // The body takes the person's own first line when they have one; if the template no longer has a line one, it goes out as written.
  const t = job[`${c.kind}_${field}`];
  const v = fillTemplate(field === 'body' ? applyHook(t, c.hook) ?? t : t, c.name);
  if (!v) fail(400, `The ${c.kind} ${field} is empty`);
  if (hasPlaceholder(v)) fail(400, `The ${c.kind} ${field} still has a {placeholder}`);
  return v;
}

async function sendContact(env, id) {
  const c = (await q(env, `SELECT c.*, (c.email!='' AND EXISTS(SELECT 1 FROM contacts o WHERE o.email=c.email AND o.id!=c.id
    AND o.status NOT IN ('New','Queued'))) AS suppressed FROM contacts c WHERE c.id=?`, id).first()) || fail(404, 'Unknown contact');
  if (c.status !== 'Queued') fail(409, 'Not queued any more');
  if (!c.email) fail(400, 'No email address yet');
  if (c.suppressed) fail(409, 'Already emailed from another job');
  const job = await getJob(env, c.job_id);
  const subject = filled(job, c, 'subject'), text = filled(job, c, 'body');
  // Claim the row atomically (also re-checking "emailed from another job") so Stop, or the same address queued twice, can't lead to a second email.
  const claimed = await q(env, `UPDATE contacts SET status='Sending' WHERE id=? AND status='Queued'
    AND NOT EXISTS(SELECT 1 FROM contacts o WHERE o.email=contacts.email AND o.id!=contacts.id AND o.status NOT IN ('New','Queued'))`, id).run();
  if (!claimed.meta.changes) fail(409, 'Already sent or emailed from another job');
  let phase = 'before';
  try {
    const s = await sender(env);
    const tok = await accessToken(env);
    const attachment = s.profile.resume_b64 ? { name: s.profile.resume_name, b64: s.profile.resume_b64 } : undefined;
    const mime = buildMime({ from: s.from, to: c.email, subject, text, attachment });
    phase = 'sending';
    const m = await gmailSend(tok, mime);
    phase = 'sent';
    const now = new Date();
    await q(env, `UPDATE contacts SET status='Sent', gmail_message_id=?, gmail_thread_id=?, sent_at=?, followup_at=?, send_error='' WHERE id=?`,
      m.id, m.threadId, now.toISOString(), new Date(now.getTime() + 7 * 86400000).toISOString(), id).run();
  } catch (e) {
    await releaseOrKeep(env, id, phase, e, e.status === 429 ? "status='Queued'" : "status='New'"); // busy Gmail: the next run tries again
    throw e;
  }
}

// Release a claim only when nothing could have gone out: failed before sending, or Gmail answered with an error.
// Otherwise (network drop mid-send, or saving failed after Gmail accepted) keep the claim so it can't be sent twice.
async function releaseOrKeep(env, id, phase, e, release, ...args) {
  const definite = phase === 'before' || (phase === 'sending' && e instanceof HttpError);
  if (definite) return q(env, `UPDATE contacts SET ${release}, send_error=? WHERE id=?`, ...args, e.message, id).run().catch(() => {});
  return q(env, 'UPDATE contacts SET send_error=? WHERE id=?', 'May have been sent; check Gmail Sent, then set the status: ' + e.message, id).run().catch(() => {});
}

// Three follow-ups, a week apart from the first email: 1 the bump (per kind), 2 add value (per job, skipped when empty), 3 the exit.
// followup_step counts the ones sent; followup_at is when the next is due (NULL when done or stopped, 'sending' while claimed).
const followupDueAt = (c, step) => new Date(Date.parse(c.sent_at) + 7 * step * 864e5).toISOString();
const nextStep = (job, done) => done === 1 && !job.value_followup.trim() ? 3 : done + 1;
function followupText(job, c, step) {
  if (step === 1) return filled(job, c, 'followup');
  const v = fillTemplate(step === 2 ? job.value_followup : EXIT_FOLLOWUP, c.name);
  if (hasPlaceholder(v)) fail(400, 'Follow-up 2 still has a {placeholder}');
  return v;
}

on('GET', '/api/followups', async ({ env }) => {
  const { results } = await q(env, `SELECT c.id, c.name, c.email, c.kind, c.job_id, c.followup_at, c.followup_step, j.title, j.company,
      j.recruiter_followup, j.engineer_followup, j.value_followup
    FROM contacts c JOIN jobs j ON j.id=c.job_id
    WHERE c.status='Sent' AND c.followup_at<=? ORDER BY c.followup_at`, nowIso()).all();
  return json(200, results.map(r => {
    const step = nextStep(r, r.followup_step);
    let text; try { text = followupText(r, r, step); } catch (e) { text = e.message; }
    return { id: r.id, name: r.name, email: r.email, job_id: r.job_id, title: r.title, company: r.company, followup_at: r.followup_at, step, text };
  }));
});

// Someone answered on LinkedIn or through a colleague: no more follow-ups for them.
on('POST', '/api/contacts/:id/stop-followups', async ({ env, id }) => {
  await q(env, "UPDATE contacts SET followup_at=NULL WHERE id=? AND followup_at!='sending'", id).run();
  return ok();
});

on('POST', '/api/contacts/:id/followup', async ({ env, id }) => {
  const c = (await q(env, 'SELECT * FROM contacts WHERE id=?', id).first()) || fail(404, 'Unknown contact');
  if (c.status !== 'Sent' || !c.followup_at || c.followup_at > nowIso()) fail(409, 'Not due for a follow-up');
  const job = await getJob(env, c.job_id);
  const step = nextStep(job, c.followup_step), text = followupText(job, c, step);
  const s = await sender(env);
  const tok = await accessToken(env);
  // Re-check the thread right now: never follow up on someone who replied or bounced since the last sync.
  const outcome = classifyThread(await gmailThread(tok, c.gmail_thread_id), s.email);
  if (outcome) {
    await q(env, 'UPDATE contacts SET status=?, checked_at=? WHERE id=?', outcome, nowIso(), id).run();
    fail(409, `Not sending: ${c.name} ${outcome === 'Replied' ? 'already replied' : 'bounced'}`);
  }
  const claimed = await q(env, "UPDATE contacts SET followup_at='sending' WHERE id=? AND status='Sent' AND followup_step=? AND followup_at=?", id, c.followup_step, c.followup_at).run();
  if (!claimed.meta.changes) fail(409, 'Already sending');
  let phase = 'before';
  try {
    const orig = await gmailHeaders(tok, c.gmail_message_id);
    const subject = /^re:/i.test(orig.subject) ? orig.subject : `Re: ${orig.subject}`;
    const mime = buildMime({ from: s.from, to: c.email, subject, text, inReplyTo: orig.messageId });
    phase = 'sending';
    await gmailReply(tok, mime, c.gmail_thread_id);
    phase = 'sent';
    const next = step < 3 ? followupDueAt(c, nextStep(job, step)) : null;
    await q(env, "UPDATE contacts SET followup_step=?, followed_up_at=?, followup_at=?, send_error='' WHERE id=?", step, nowIso(), next, id).run();
    return ok();
  } catch (e) {
    await releaseOrKeep(env, id, phase, e, 'followup_at=?', c.followup_at);
    throw e;
  }
});

on('POST', '/api/sync', async ({ env }) => {
  // ponytail: 40 threads per call because the free plan allows 50 outside requests; later loads check the rest.
  const { results } = await env.DB.prepare(`SELECT id, gmail_thread_id FROM contacts WHERE status='Sent' AND gmail_thread_id IS NOT NULL
    ORDER BY checked_at IS NOT NULL, checked_at LIMIT 40`).all();
  if (!results.length) return json(200, { checked: 0, changed: 0 });
  const s = await sender(env);
  const tok = await accessToken(env);
  // A revoked Google token must surface (401), not look like "no replies". Other per-thread errors are skipped and retried later.
  // 10 at a time: all 40 at once can trip Gmail's per-minute limit and make a follow-up sent at the same moment fail.
  const threads = [];
  for (let i = 0; i < results.length; i += 10)
    threads.push(...await Promise.all(results.slice(i, i + 10).map(c => gmailThread(tok, c.gmail_thread_id).catch(e => { if (e.status === 401) throw e; return null; }))));
  const now = nowIso();
  let changed = 0;
  const stmts = [];
  results.forEach((c, i) => {
    if (!threads[i]) return;
    const status = classifyThread(threads[i], s.email);
    if (status) changed++;
    stmts.push(status ? q(env, 'UPDATE contacts SET status=?, checked_at=? WHERE id=?', status, now, c.id)
      : q(env, 'UPDATE contacts SET checked_at=? WHERE id=?', now, c.id));
  });
  if (stmts.length) await env.DB.batch(stmts);
  return json(200, { checked: stmts.length, changed });
});

// ---------- background sending: Cloudflare runs tick() every minute ----------
// Per email domain: 2 bounces since the last Resume pause it. Built (format) addresses go 3 as a test, then wait
// for late bounces: Google answers within a minute, Microsoft 365 took up to 29 minutes in real data.
// Free plan, per run: 10 ms CPU (an email with the resume costs ~2 ms, an idle run 3-5 ms), 50 outside requests, 50 D1 queries.
// So one email per run, and every per-domain or per-message lookup is done in bulk.
const WAIT_MINUTES = { google: 5, microsoft: 30, other: 30 };
const INBOX_MESSAGES_PER_TICK = 15;
const domainOf = email => String(email).slice(String(email).indexOf('@') + 1).toLowerCase();
const waitAfter = (sentAt, provider) => new Date(Date.parse(sentAt) + (WAIT_MINUTES[provider] || WAIT_MINUTES.other) * 60000).toISOString();

async function providerOf(env, domain) {
  let provider = 'other';
  try {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`, { headers: { accept: 'application/dns-json' } });
    provider = providerFromMx(((await r.json()).Answer || []).map(a => String(a.data)));
  } catch { /* unknown provider: treat as slow */ }
  await q(env, 'INSERT INTO domains(domain,provider) VALUES(?,?) ON CONFLICT(domain) DO UPDATE SET provider=excluded.provider', domain, provider).run();
  return provider;
}

// Sending state of several email domains in 3 queries: bounces since Resume, built addresses sent since the format was approved.
async function domainStates(env, domains) {
  const out = new Map(domains.map(d => [d, { domain: d, provider: '', resumed_at: '', approved_at: '', bounced: 0, built: [] }]));
  if (!domains.length) return out;
  const marks = domains.map(() => '?').join(','), dom = "lower(substr(email, instr(email,'@')+1))";
  const [dRows, pRows, cRows] = await Promise.all([
    q(env, `SELECT domain, provider, resumed_at FROM domains WHERE domain IN (${marks})`, ...domains).all(),
    q(env, `SELECT domain, approved_at FROM patterns WHERE domain IN (${marks})`, ...domains).all(),
    q(env, `SELECT ${dom} AS domain, status, email_origin, sent_at FROM contacts WHERE sent_at IS NOT NULL AND ${dom} IN (${marks})`, ...domains).all(),
  ]);
  for (const r of dRows.results) Object.assign(out.get(r.domain), { provider: r.provider, resumed_at: r.resumed_at });
  for (const r of pRows.results) out.get(r.domain).approved_at = r.approved_at || '';
  for (const r of cRows.results) {
    const s = out.get(r.domain);
    if (r.status === 'Bounced' && r.sent_at > s.resumed_at) s.bounced++;
    if (r.email_origin === 'pattern' && r.sent_at > s.approved_at) s.built.push(r.sent_at);
  }
  for (const s of out.values()) {
    s.built.sort();
    s.paused = s.bounced >= 2;
    s.testLeft = Math.max(0, 3 - s.built.length);
    s.waitUntil = s.testLeft ? '' : waitAfter(s.built[2], s.provider);
  }
  return out;
}

const headerOf = (m, name) => (m.payload?.headers || []).find(h => h.name.toLowerCase() === name)?.value || '';
const addressOf = v => (v.match(/<([^>]+)>/)?.[1] ?? v).trim().toLowerCase();

// New mail since the last run, archived mail included. A message in a sent thread, or a bounce notice naming a sent address
// (Gmail sometimes files those in their own thread), marks Bounced; real mail from a contact marks Replied (auto-replies don't).
// Returns false while changes are left over, so nothing is sent before those possible bounces are read.
async function scanInbox(env, tok, owner) {
  const a = await env.DB.prepare('SELECT history_id FROM auth WHERE id=1').first();
  const restart = async () => {
    await q(env, 'UPDATE auth SET history_id=? WHERE id=1', String((await gmailProfile(tok)).historyId)).run();
    return true;
  };
  if (!a?.history_id) return restart();
  let h;
  try { h = await gmailHistory(tok, a.history_id); } catch (e) { if (e.status === 404) return restart(); throw e; }
  const records = h.history || [];
  let last = a.history_id, fetched = 0, caughtUp = !h.nextPageToken;
  const { results: sent } = records.length
    ? await env.DB.prepare("SELECT id, lower(email) AS email, gmail_thread_id FROM contacts WHERE status='Sent'").all() : { results: [] };
  const byThread = new Map(sent.map(c => [c.gmail_thread_id, c.id])), byEmail = new Map(sent.map(c => [c.email, c.id]));
  const outcome = new Map();
  for (const rec of records) {
    const added = rec.messagesAdded || [];
    if (fetched && fetched + added.length > INBOX_MESSAGES_PER_TICK) { caughtUp = false; break; } // whole changes only; the rest next run
    for (const { message } of added) {
      fetched++;
      let m;
      try { m = await gmailMessageMeta(tok, message.id); } catch (e) { if (e.status === 404) continue; throw e; } // deleted since
      const from = addressOf(headerOf(m, 'from'));
      if (!from || from === owner) continue;
      const bounce = /mailer-daemon|postmaster/.test(from);
      if (!bounce && isAutoReply(m.payload?.headers)) continue;
      if (bounce && isDelayNotice(m.payload?.headers)) continue; // still retrying, not a bounce
      const failed = headerOf(m, 'x-failed-recipients').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      const ids = byThread.has(m.threadId) ? [byThread.get(m.threadId)] : (bounce ? failed : [from]).map(e => byEmail.get(e)).filter(Boolean);
      for (const id of ids) outcome.set(id, bounce ? 'Bounced' : 'Replied');
    }
    last = rec.id;
  }
  if (caughtUp && h.historyId) last = h.historyId;
  const now = nowIso();
  await env.DB.batch([
    ...[...outcome].map(([id, status]) => q(env, "UPDATE contacts SET status=?, checked_at=? WHERE id=? AND status='Sent'", status, now, id)),
    q(env, 'UPDATE auth SET history_id=? WHERE id=1', String(last)),
  ]);
  return caughtUp;
}

async function tick(env) {
  const a = await env.DB.prepare('SELECT email FROM auth WHERE id=1').first();
  if (!a) return;
  // One run at a time (overlapping runs could stretch a domain's 3-address test). A run takes ~1 s; the lock expires after 2 minutes.
  const now = Date.now();
  const lock = await q(env, 'UPDATE auth SET tick_lock=? WHERE id=1 AND tick_lock < ?', new Date(now + 120000).toISOString(), new Date(now).toISOString()).run();
  if (!lock.meta.changes) return;
  try {
    const tok = await accessToken(env); // a revoked Google sign-in stops the run here, before anything is claimed
    if (await scanInbox(env, tok, a.email.toLowerCase())) await sendNext(env);
    await env.DB.prepare("UPDATE auth SET tick_error='' WHERE id=1").run();
  } catch (e) {
    await q(env, 'UPDATE auth SET tick_error=? WHERE id=1', e.message).run().catch(() => {});
  } finally {
    await env.DB.prepare("UPDATE auth SET tick_lock='' WHERE id=1").run().catch(() => {});
  }
}

// One email per run: Hunter-found and typed addresses first, then built ones as the domain's test batch and wait allow.
async function sendNext(env) {
  const { results: queued } = await env.DB.prepare(`SELECT id, email, email_origin FROM contacts WHERE status='Queued'
    ORDER BY email_origin='pattern', id`).all();
  if (!queued.length) return;
  const states = await domainStates(env, [...new Set(queued.map(c => domainOf(c.email)))]);
  const now = nowIso();
  for (const c of queued) {
    const s = states.get(domainOf(c.email));
    if (s.paused) {
      // Out of the queue and the format needs accepting again, so Resume can't restart a queue that is bouncing.
      if (!s.stopped) {
        s.stopped = true;
        const why = `${s.bounced} bounces: addresses at ${s.domain} bounced since ${(s.resumed_at || s.approved_at || '').slice(0, 10) || 'the start'}`;
        await env.DB.batch([
          q(env, `UPDATE contacts SET status='New', send_error=? WHERE status='Queued' AND lower(substr(email, instr(email,'@')+1))=?`,
            `Taken out of the queue: ${why}. Check the format, then accept it again.`, s.domain),
          q(env, 'UPDATE patterns SET approved_at=NULL, flag=? WHERE domain=? AND approved_at IS NOT NULL', why, s.domain),
        ]);
      }
      continue;
    }
    if (c.email_origin === 'pattern' && !s.testLeft) {
      if (!s.provider) { s.provider = await providerOf(env, s.domain); s.waitUntil = waitAfter(s.built[2], s.provider); }
      if (s.waitUntil > now) continue;
    }
    try { await sendContact(env, c.id); } catch (e) {
      if (e.status === 401 || e.status === 429) throw e;
      // Not claimed (template problem, address already emailed, Stopped meanwhile): out of the queue, with the reason.
      await q(env, "UPDATE contacts SET status='New', send_error=? WHERE id=? AND status='Queued'", e.message, c.id).run();
    }
    return;
  }
}

// ---------- startup leads: a morning run finds funded / YC / HN-hiring startups; the best 5 a day become jobs ----------
const LEADS_PER_DAY = 5, LEAD_MIN_FIT = 60, FRESH_HOURS = 7 * 24;
// Akshay only wants roles first posted in the last 7 days. A role the app saw on an earlier day (same link or title) is a repost.
const isFresh = iso => !!iso && Date.now() - Date.parse(iso) < FRESH_HOURS * 3600000;
const hasFreshRole = l => (typeof l.roles === 'string' ? JSON.parse(l.roles) : l.roles).some(r => isFresh(r.posted_at) && isFresh(r.first_seen));
async function jobFromLead(env, l) {
  const roles = JSON.parse(l.roles), role = roles.find(r => r.verified) || roles[0] || { title: 'Software Engineer', url: '' };
  const description = [l.why, `Fit ${l.fit}: ${l.fit_notes}`, ...roles.map(r => `${r.verified ? 'Open role' : 'Hint'}: ${r.title} ${r.years ? '(' + r.years + ' yrs) ' : ''}${r.url}`)].join('\n');
  const r = await q(env, "INSERT INTO jobs(title,company,url,description,domain,hunter,lead_id,fit,fit_notes) VALUES(?,?,?,?,?,'later',?,?,?)",
    role.title, l.company, role.url || l.source_url, description, l.domain, l.id, l.fit, l.fit_notes).run();
  const id = r.meta.last_row_id;
  await q(env, "UPDATE leads SET status='job', job_id=? WHERE id=?", id, l.id).run();
  await fireRoutine(env, id);
  return id;
}

const PEOPLE_PER_COMPANY = 2; // the rest of the day's slots go to other companies
// People to connect with (daily run). Skips anyone already saved or already emailed (same name at the same company).
const knownPeople = async env => (await env.DB.prepare(`SELECT name, company, linkedin_url FROM people
  UNION SELECT name, employer, source FROM contacts`).all()).results.map(p => ({ ...p, linkedin_url: linkedinProfile(p.linkedin_url) }));
on('GET', '/api/agent/people/known', async ({ env }) => json(200, { people: await knownPeople(env) }));
on('POST', '/api/agent/people', async ({ env, body }) => {
  let incoming;
  try { incoming = validatePeople(body); } catch (e) { fail(400, e.message); }
  const known = await knownPeople(env), now = nowIso();
  const dnc = new Set((await env.DB.prepare('SELECT key FROM do_not_contact').all()).results.map(r => r.key));
  const urls = new Set(known.map(k => k.linkedin_url).filter(Boolean)), names = new Set(known.map(k => `${k.name}|${k.company}`.toLowerCase()));
  const perCompany = new Map((await env.DB.prepare('SELECT lower(trim(company)) AS c, COUNT(*) AS n FROM people GROUP BY 1').all()).results.map(r => [r.c, r.n]));
  const fresh = incoming.filter(p => {
    const key = `${p.name}|${p.company}`.toLowerCase(), co = p.company.trim().toLowerCase();
    if (urls.has(p.linkedin_url) || names.has(key) || personKeys(p).some(k => dnc.has(k)) || (perCompany.get(co) || 0) >= PEOPLE_PER_COMPANY) return false;
    urls.add(p.linkedin_url); names.add(key); perCompany.set(co, (perCompany.get(co) || 0) + 1); return true;
  });
  if (fresh.length) await env.DB.batch(fresh.map(p => q(env, `INSERT OR IGNORE INTO people(name, role, company, kind, location, linkedin_url, reason, signals, activity, note, action, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, p.name, p.role, p.company, p.kind, p.location, p.linkedin_url, p.reason, p.signals, p.activity, p.note, p.action, now, now)));
  return json(200, { saved: fresh.length, skipped: incoming.length - fresh.length });
});

// Weekly post drafts (Sunday run). week = the most recent Sunday (UTC), so a rerun mid-week replaces the same week's drafts.
const postWeek = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - d.getUTCDay())).toISOString().slice(0, 10);
on('GET', '/api/agent/posts', async ({ env }) => json(200, { posts: (await q(env,
  'SELECT week, idea, status FROM posts WHERE week >= ? ORDER BY id DESC', postWeek(new Date(Date.now() - 56 * 864e5))).all()).results }));
on('POST', '/api/agent/posts', async ({ env, body }) => {
  let incoming;
  try { incoming = validatePosts(body); } catch (e) { fail(400, e.message); }
  const week = postWeek(), now = nowIso();
  // On-demand runs send add: true, so they never wipe the Sunday drafts.
  await env.DB.batch([...(body.add ? [] : [q(env, "DELETE FROM posts WHERE week=? AND status='draft'", week)]), ...incoming.map(p => q(env,
    'INSERT INTO posts(week, idea, why, evidence, audience, draft, question, media, hashtags, mentions, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    week, p.idea, p.why, p.evidence, p.audience, p.draft, p.question, p.media, p.hashtags, p.mentions, now))]);
  return json(200, { saved: incoming.length, week });
});

// Recent work from every GitHub repo, for the posts run (the routine itself can only read this repo).
// With GITHUB_TOKEN it also sees private repos and avoids the low keyless rate limit on shared Cloudflare addresses.
on('GET', '/api/agent/github', async ({ env }) => {
  const prof = await env.DB.prepare('SELECT github_url FROM profile WHERE id=1').first();
  const owner = /github\.com\/([\w-]+)/i.exec(prof?.github_url || '')?.[1] || fail(400, 'Add your GitHub link in Profile');
  const token = secret(env.GITHUB_TOKEN), since = new Date(Date.now() - 14 * 864e5).toISOString();
  const gh = async (path, raw) => {
    const r = await fetch('https://api.github.com' + path, { headers: { 'User-Agent': 'outreach-lite',
      Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json', ...(token && { Authorization: `Bearer ${token}` }) } });
    if (!r.ok) fail(502, `GitHub ${r.status} on ${path.split('?')[0]}`);
    return raw ? r.text() : r.json();
  };
  const all = await gh(token ? '/user/repos?affiliation=owner&sort=pushed&per_page=30' : `/users/${owner}/repos?sort=pushed&per_page=30`);
  const repos = await Promise.all(all.filter(r => !r.fork && r.pushed_at >= since).slice(0, 8).map(async r => ({
    name: r.name, description: r.description || '', language: r.language || '', url: r.html_url, private: r.private, pushed_at: r.pushed_at,
    commits: (await gh(`/repos/${r.full_name}/commits?since=${since}&per_page=30`).catch(() => []))
      .map(c => ({ sha: c.sha.slice(0, 7), date: c.commit.author?.date, message: c.commit.message.slice(0, 500) })),
    readme: (await gh(`/repos/${r.full_name}/readme`, true).catch(() => '')).slice(0, 2000),
  })));
  return json(200, { owner, since, repos });
});

on('POST', '/api/agent/leads', async ({ env, body }) => {
  const now = nowIso(), seen = new Map(), byName = new Map();
  let incoming = validateLeads(body);
  if (incoming.length) {
    const names = incoming.map(l => l.company.toLowerCase());
    const { results } = await q(env, `SELECT domain, lower(company) AS name, roles FROM leads WHERE domain IN (${incoming.map(() => '?').join(',')})
      OR lower(company) IN (${names.map(() => '?').join(',')})`, ...incoming.map(l => l.domain), ...names).all();
    for (const o of results) { seen.set(o.domain, JSON.parse(o.roles)); byName.set(o.name, o.domain); }
    // One lead per company: a second domain for a company already listed (fieldguide.io / fieldguide.com) updates that lead.
    incoming = incoming.map(l => ({ ...l, domain: byName.get(l.company.toLowerCase()) || l.domain }));
  }
  const leads = incoming.map(l => ({ ...l, roles: l.roles.map(r => {
    const before = (seen.get(l.domain) || []).find(o => (r.url && o.url === r.url) || o.title.toLowerCase() === r.title.toLowerCase());
    return { ...r, first_seen: before?.first_seen || now };
  }).filter(r => !r.repost && isFresh(r.posted_at) && isFresh(r.first_seen)) })).filter(l => l.roles.length);
  if (leads.length) await env.DB.batch(leads.map(l => q(env, `INSERT INTO leads(domain,company,why,source_url,location,fit,fit_notes,roles,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(domain) DO UPDATE SET company=excluded.company, why=excluded.why, source_url=excluded.source_url,
    location=excluded.location, fit=excluded.fit, fit_notes=excluded.fit_notes, roles=excluded.roles, updated_at=excluded.updated_at`,
    l.domain, l.company, l.why, l.source_url, l.location, l.fit, l.fit_notes, JSON.stringify(l.roles), now, now)));
  const made = (await q(env, 'SELECT COUNT(*) AS n FROM jobs WHERE lead_id IS NOT NULL AND created_at >= ?', now.slice(0, 10)).first()).n;
  const { results: best } = await q(env, `SELECT * FROM leads WHERE status='open' AND fit >= ? AND roles LIKE '%"verified":true%'
    AND NOT EXISTS(SELECT 1 FROM jobs WHERE domain=leads.domain) ORDER BY fit DESC`, LEAD_MIN_FIT).all();
  const jobs = [];
  for (const l of best.filter(hasFreshRole).slice(0, Math.max(0, LEADS_PER_DAY - made))) jobs.push(await jobFromLead(env, l));
  return json(200, { ok: true, saved: leads.length, dropped_not_fresh: incoming.length - leads.length, jobs });
});

// ---------- Emerging opportunities: openings without a posting yet ----------
const OPP_JSON = ['confirmed', 'inferred', 'unknown', 'evidence', 'roles'];
const OPP_FIELDS = ['company', 'domain', 'initiative', 'initiative_key', 'category', 'status', 'summary', ...OPP_JSON,
  'recurrence', 'next_intake', 'apply_url', 'fit', 'fit_notes', 'eligibility', 'next_action'];
const parseOpp = o => o && { ...o, ...Object.fromEntries(OPP_JSON.map(k => [k, JSON.parse(o[k] || '[]')])) };
const getOpp = async (env, id) => parseOpp(await q(env, 'SELECT * FROM opportunities WHERE id=?', id).first()) || fail(404, 'Unknown opportunity');
// Bounded rechecks: open things are looked at again, finished ones never. Each leads run rechecks at most 3.
const RECHECK_DAYS = { active: 7, upcoming: 14, recurring_unknown: 30, signal: 30 };
const recheckAt = status => RECHECK_DAYS[status] ? new Date(Date.now() + RECHECK_DAYS[status] * 864e5).toISOString() : null;
const DUE_LIMIT = 3;

async function saveOpp(env, id, o) {
  const now = nowIso();
  await q(env, `UPDATE opportunities SET ${OPP_FIELDS.map(f => f + '=?').join(',')}, run='done', error='', last_checked=?, recheck_at=? WHERE id=?`,
    ...OPP_FIELDS.map(f => OPP_JSON.includes(f) ? JSON.stringify(o[f]) : o[f]), now, recheckAt(o.status), id).run();
}
// Same company (by domain or name) and the same initiative however it's worded.
const findSameOpp = (env, o, exceptId = 0) => q(env, `SELECT * FROM opportunities WHERE initiative_key=? AND id!=?
  AND ((domain!='' AND domain=?) OR lower(company)=lower(?)) ORDER BY id LIMIT 1`, o.initiative_key, exceptId, o.domain, o.company).first().then(parseOpp);
// Nothing new (same status, no new evidence link): keep what's there and note the check.
const nothingNew = (prev, o) => prev.run === 'done' && prev.status === o.status && o.evidence.every(e => prev.evidence.some(p => p.url === e.url));

const oppDescription = o => [o.summary, ...o.confirmed.map(s => 'Confirmed: ' + s), ...o.inferred.map(s => 'Likely: ' + s),
  ...o.unknown.map(s => 'Not confirmed: ' + s), o.fit != null ? `Fit ${o.fit}: ${o.fit_notes}` : '', o.eligibility && 'Eligibility: ' + o.eligibility,
  ...o.evidence.map(e => `Source${e.date ? ' (' + e.date + ')' : ''}: ${e.url}`)].filter(Boolean).join('\n');

on('GET', '/api/opportunities', async ({ env }) => json(200, (await env.DB.prepare(
  "SELECT * FROM opportunities ORDER BY state='dismissed', id DESC").all()).results.map(parseOpp)));
// "Investigate something": a company, links and/or a note. The note is a tip to check, never a fact.
on('POST', '/api/opportunities', async ({ env, body }) => {
  const company = clean(body.company, 200), urls = clean(body.urls, 2000), note = clean(body.note, 2000);
  if (!company && !urls && !note) fail(400, 'Give a company, a link or a note');
  const request = [urls && 'Links: ' + urls, note].filter(Boolean).join('\n');
  const r = await q(env, "INSERT INTO opportunities(company, request, run) VALUES(?,?,'investigating')", company, request || company).run();
  const id = r.meta.last_row_id;
  try {
    await q(env, 'UPDATE opportunities SET session_url=? WHERE id=?', await startRoutine(env, `opp_id=${id}`), id).run();
  } catch (e) { await q(env, "UPDATE opportunities SET run='failed', error=? WHERE id=?", e.message, id).run(); }
  return json(200, { id });
});
// One email job per company. A person or opportunity at a company that already has a job reuses it (no second research run).
async function companyJob(env, { company, domain = '', title, url = '', description, fit = null, fit_notes = '' }) {
  const have = await q(env, "SELECT id FROM jobs WHERE lower(trim(company))=lower(trim(?)) OR (?!='' AND domain=?) ORDER BY id DESC", company, domain, domain).first();
  if (have) return have.id;
  const id = (await q(env, "INSERT INTO jobs(title,company,url,description,domain,hunter,fit,fit_notes) VALUES(?,?,?,?,?,'later',?,?)",
    title, company, url, description, domain, fit, fit_notes).run()).meta.last_row_id;
  await fireRoutine(env, id);
  return id;
}
const oppJob = (env, o) => companyJob(env, { company: o.company, domain: o.domain, title: o.roles[0] || o.initiative || 'Software Engineer',
  url: o.apply_url || o.evidence[0]?.url || '', description: oppDescription(o), fit: o.fit, fit_notes: o.fit_notes });
on('POST', '/api/opportunities/:id/email', async ({ env, id }) => {
  const o = await getOpp(env, id), job_id = o.job_id || await oppJob(env, o);
  await q(env, 'UPDATE opportunities SET job_id=? WHERE id=?', job_id, id).run();
  return json(200, { job_id });
});
on('POST', '/api/people/:id/email', async ({ env, id }) => {
  const p = await q(env, 'SELECT * FROM people WHERE id=?', id).first() || fail(404, 'Unknown person');
  return json(200, { job_id: await companyJob(env, { company: p.company, title: 'Software Engineer',
    description: [`Found through People: ${p.name}, ${p.role}.`, p.reason, p.signals && 'Signals: ' + p.signals].filter(Boolean).join('\n') }) });
});
on('POST', '/api/opportunities/:id/state', async ({ env, id, body }) => {
  if (!OPP_STATES.includes(body.state)) fail(400, `state must be one of ${OPP_STATES.join(', ')}`);
  await getOpp(env, id);
  await q(env, 'UPDATE opportunities SET state=? WHERE id=?', body.state, id).run();
  return ok();
});

on('GET', '/api/agent/opportunities/due', async ({ env }) => json(200, (await q(env, `SELECT * FROM opportunities
  WHERE recheck_at<=? AND state NOT IN ('dismissed','applied') AND run!='investigating'
  ORDER BY next_intake='', next_intake, json_array_length(evidence) DESC, state='interesting' DESC, id LIMIT ?`, nowIso(), DUE_LIMIT).all()).results.map(parseOpp)));
on('GET', '/api/agent/opportunities/:id', async ({ env, id }) => json(200, {
  opportunity: await getOpp(env, id),
  profile: (await env.DB.prepare(`SELECT ${PROFILE_FIELDS.join(',')}, resume_name, resume_b64 FROM profile WHERE id=1`).first()) || {},
}));
// Found by the daily leads run. Saved for you to look at; never turned into a job by itself.
// A find worth emailing (fit 60+, something known) becomes an email job, like a lead.
on('POST', '/api/agent/opportunities', async ({ env, body }) => {
  const same = await findSameOpp(env, validateOpportunity(body));
  const o = validateOpportunity(body, same);
  let id = same?.id;
  if (same && nothingNew(same, o)) await q(env, 'UPDATE opportunities SET last_checked=?, recheck_at=? WHERE id=?', nowIso(), recheckAt(o.status), same.id).run();
  else if (same) await saveOpp(env, same.id, o);
  else { id = (await q(env, "INSERT INTO opportunities(company) VALUES(?)", o.company).run()).meta.last_row_id; await saveOpp(env, id, o); }
  const saved = await getOpp(env, id);
  if (!saved.job_id && saved.fit >= LEAD_MIN_FIT && saved.status !== 'insufficient')
    await q(env, 'UPDATE opportunities SET job_id=? WHERE id=?', await oppJob(env, saved), id).run();
  return json(200, { ok: true, id });
});
// What an investigation (or a recheck) found. Anything real gets one linked job, where the same run finds people
// and writes the emails through the usual job routes.
on('POST', '/api/agent/opportunities/:id', async ({ env, id, body }) => {
  const prev = await getOpp(env, id);
  const o = validateOpportunity(body, prev);
  if (nothingNew(prev, o)) {
    await q(env, "UPDATE opportunities SET last_checked=?, recheck_at=?, run='done' WHERE id=?", nowIso(), recheckAt(o.status), id).run();
    return json(200, { ok: true, job_id: prev.job_id });
  }
  await saveOpp(env, id, o);
  let jobId = prev.job_id;
  if (!jobId && o.status !== 'insufficient') {
    const now = nowIso();
    const r = await q(env, `INSERT INTO jobs(title,company,url,description,domain,hunter,fit,fit_notes,status,session_url,research_at,progress,progress_at)
      VALUES(?,?,?,?,?,'later',?,?,'researching',?,?,'Finding people for this opportunity',?)`,
      o.roles[0] || o.initiative, o.company, o.apply_url || o.evidence[0]?.url || '', oppDescription(o), o.domain, o.fit, o.fit_notes, prev.session_url, now, now).run();
    jobId = r.meta.last_row_id;
    await q(env, 'UPDATE opportunities SET job_id=? WHERE id=?', jobId, id).run();
  }
  return json(200, { ok: true, job_id: jobId ?? null });
});
on('POST', '/api/agent/opportunities/:id/fail', async ({ env, id, body }) => {
  await getOpp(env, id);
  await q(env, "UPDATE opportunities SET run='failed', error=? WHERE id=?", clean(body.error, 1000) || 'Investigation failed', id).run();
  return ok();
});

on('GET', '/api/people', async ({ env }) => json(200, (await env.DB.prepare(
  "SELECT p.*, (SELECT max(id) FROM jobs j WHERE lower(trim(j.company))=lower(trim(p.company))) AS job_id FROM people p ORDER BY status='new' DESC, id DESC").all()).results)); // ponytail: whole list for in-browser search; page it past a few thousand
on('POST', '/api/people/:id/status', async ({ env, id, body }) => {
  if (!['new', 'sent', 'skipped', 'accepted'].includes(body.status)) fail(400, 'status must be new, sent, skipped or accepted');
  await q(env, 'UPDATE people SET status=?, updated_at=? WHERE id=?', body.status, nowIso(), id).run(); return ok();
});
on('GET', '/api/posts', async ({ env }) => json(200, (await env.DB.prepare(
  "SELECT * FROM posts WHERE week=(SELECT max(week) FROM posts) OR status='draft' ORDER BY week DESC, id").all()).results));
on('POST', '/api/posts/:id/status', async ({ env, id, body }) => {
  if (!['draft', 'posted', 'skipped'].includes(body.status)) fail(400, 'status must be draft, posted or skipped');
  await q(env, 'UPDATE posts SET status=? WHERE id=?', body.status, id).run(); return ok();
});
on('GET', '/api/leads', async ({ env }) => {
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  // Newest day first; within a day, leads not emailed yet first, then best fit.
  const { results } = await q(env, `SELECT l.*, (SELECT COUNT(*) FROM contacts c WHERE c.job_id=l.job_id AND c.status NOT IN ('New','Queued')) AS sent
    FROM leads l WHERE l.status!='dismissed' AND l.updated_at > ? ORDER BY substr(l.created_at,1,10) DESC, sent > 0, l.fit DESC, l.id`, since).all();
  return json(200, results.filter(l => l.job_id || hasFreshRole(l)).map(l => ({ ...l, roles: JSON.parse(l.roles) })));
});
on('POST', '/api/leads/:id/dismiss', async ({ env, id }) => { await q(env, "UPDATE leads SET status='dismissed' WHERE id=?", id).run(); return ok(); });
on('POST', '/api/leads/:id/job', async ({ env, id }) => {
  const l = (await q(env, 'SELECT * FROM leads WHERE id=?', id).first()) || fail(404, 'Unknown lead');
  if (l.job_id) return json(200, { id: l.job_id });
  return json(201, { id: await jobFromLead(env, l) });
});
on('POST', '/api/leads/run', async ({ env }) => json(200, { ok: true, url: await startRoutine(env, 'leads') }));
// On-demand people and posts runs. The optional focus or topic rides in the payload after "now: ".
const runText = (mode, v) => {
  const f = String(v ?? '').trim();
  if (f.length > 300) fail(400, 'Keep it under 300 characters');
  return f ? `${mode} now: ${f}` : `${mode} now`;
};
on('POST', '/api/people/run', async ({ env, body }) => json(200, { ok: true, url: await startRoutine(env, runText('people', body.focus)) }));
on('POST', '/api/posts/run', async ({ env, body }) => json(200, { ok: true, url: await startRoutine(env, runText('posts', body.topic)) }));

// ---------- agent API (routine) — read job/profile, write results; never sends email ----------
const setProgress = (env, id, step) => q(env, "UPDATE jobs SET progress=?, progress_at=? WHERE id=? AND status='researching'", step, nowIso(), id).run();

// A short line on what the research run is doing, shown in the jobs list.
on('POST', '/api/agent/jobs/:id/progress', async ({ env, id, body }) => { await setProgress(env, id, clean(body.step, 120)); return ok(); });

on('GET', '/api/agent/profile', async ({ env }) => json(200,
  (await env.DB.prepare(`SELECT ${PROFILE_FIELDS.join(',')}, resume_name, resume_b64 FROM profile WHERE id=1`).first()) || {}));

on('GET', '/api/agent/jobs/:id', async ({ env, id }) => json(200, {
  job: await getJob(env, id),
  started: await setProgress(env, id, 'Reading the job and your resume').then(() => true),
  profile: (await env.DB.prepare(`SELECT ${PROFILE_FIELDS.join(',')}, resume_name, resume_b64 FROM profile WHERE id=1`).first()) || {},
}));

on('POST', '/api/agent/jobs/:id/results', async ({ env, id, body }) => {
  await getJob(env, id);
  const r = validateResults(body);
  const stmts = [keepTemplates(env, id), q(env, "UPDATE jobs SET domain=?, size_mode=?, status='ready', error='', fit=?, fit_notes=? WHERE id=?", r.domain, r.size_mode, r.fit, r.fit_notes, id),
    // Templates freeze once any send for this job has started; the check lives inside the UPDATE so it can't race a send.
    q(env, `UPDATE jobs SET ${TEMPLATE_FIELDS.map(f => f + '=?').join(',')} WHERE id=?
      AND NOT EXISTS(SELECT 1 FROM contacts WHERE job_id=jobs.id AND status!='New')`, ...TEMPLATE_FIELDS.map(f => r.templates[f]), id)];
  if (r.pattern) stmts.push(q(env, `INSERT INTO patterns(domain,pattern,evidence,matched,sample,sources,conflicts) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(domain) DO UPDATE SET pattern=excluded.pattern, evidence=excluded.evidence, matched=excluded.matched, sample=excluded.sample,
    sources=excluded.sources, conflicts=excluded.conflicts WHERE patterns.approved_at IS NULL`,
    r.domain, r.pattern.pattern, r.pattern.evidence, r.pattern.matched, r.pattern.sample, r.pattern.sources, r.pattern.conflicts));
  // One row per person per job: re-runs and second sources often give the same name with a slightly different URL.
  for (const c of r.contacts) stmts.push(q(env, `INSERT OR IGNORE INTO contacts(job_id,kind,name,role,employer,source,reason,location,email,email_origin,email_source,
      role_type,rank,rank_why,employment,evidence_url,evidence_date,hook,hook_url)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM contacts WHERE job_id=? AND lower(trim(name))=lower(trim(?)))`,
    id, c.kind, c.name, c.role, c.employer, c.source, c.reason, c.location, c.email,
    c.email ? (c.email_source ? 'published' : 'found') : '', c.email_source,
    c.role_type, c.rank, c.rank_why, c.employment, c.evidence_url, c.evidence_date, c.hook, c.hook_url, id, c.name));
  await env.DB.batch(stmts);
  await fillEmails(env, r.domain);
  return json(200, { ok: true, contacts: r.contacts.length });
});

// What the daily review looks at: the last 30 days of sends, per company, per job and per email type.
// What happened at this domain before, so research doesn't propose a format that already bounced there.
// "enough" marks 20+ sends: below that a rate means little, though 2 bounces on one format still matter.
on('GET', '/api/agent/domain-history', async ({ env, url }) => {
  const domain = clean(url.searchParams.get('domain'), 253).toLowerCase();
  if (!isDomain(domain)) fail(400, 'domain must look like acme.com');
  const SUMS = "COUNT(*) AS sent, COALESCE(SUM(c.status='Bounced'),0) AS bounced";
  const base = "FROM contacts c LEFT JOIN patterns p ON p.domain=? WHERE c.sent_at IS NOT NULL AND lower(substr(c.email, instr(c.email,'@')+1))=?";
  const { results: formats } = await q(env, `SELECT COALESCE(NULLIF(c.pattern,''), p.pattern, '') AS pattern, ${SUMS} ${base} AND c.email_origin='pattern' GROUP BY 1 ORDER BY sent DESC`, domain, domain).all();
  const found = await q(env, `SELECT ${SUMS} ${base} AND c.email_origin!='pattern'`, domain, domain).first();
  const st = (await domainStates(env, [domain])).get(domain);
  return json(200, { domain, paused: st.paused, provider: st.provider, formats: formats.map(f => ({ ...f, enough: f.sent >= 20 })), found });
});

on('GET', '/api/agent/report', async ({ env }) => {
  const ago = days => new Date(Date.now() - days * 86400000).toISOString();
  const totals = since => q(env, `SELECT COUNT(*) AS sent, COALESCE(SUM(status='Bounced'),0) AS bounced, COALESCE(SUM(status='Replied'),0) AS replied
    FROM contacts WHERE sent_at > ?`, since).first();
  const { results: domains } = await q(env, `SELECT lower(substr(email, instr(email,'@')+1)) AS domain, COUNT(*) AS sent,
    SUM(status='Bounced') AS bounced, SUM(status='Replied') AS replied, SUM(email_origin='pattern') AS built, SUM(email_origin='found') AS found
    FROM contacts WHERE sent_at > ? GROUP BY domain ORDER BY bounced DESC, sent DESC`, ago(30)).all();
  const names = domains.map(d => d.domain);
  const states = await domainStates(env, names);
  const pats = names.length ? (await q(env, `SELECT domain, pattern, evidence FROM patterns WHERE domain IN (${names.map(() => '?').join(',')})`, ...names).all()).results : [];
  const cache = pats.length ? (await env.DB.prepare('SELECT key, body FROM hunter_cache').all()).results : [];
  const pat = new Map(pats.map(p => [p.domain, p]));
  for (const d of domains) {
    const st = states.get(d.domain), p = pat.get(d.domain);
    Object.assign(d, { provider: st.provider, paused: st.paused, pattern: p?.pattern || '', evidence: p?.evidence || '',
      format_strength: p ? strengthFromRows(cache, d.domain, p.pattern) : null });
  }
  const { results: by_kind } = await q(env, `SELECT kind, COUNT(*) AS sent, SUM(status='Replied') AS replied FROM contacts
    WHERE sent_at > ? GROUP BY kind`, ago(30)).all();
  const { results: jobs } = await env.DB.prepare(`SELECT j.id, j.company, j.title, j.status, j.size_mode, j.domain, j.error, j.created_at,
    COUNT(c.id) AS people, SUM(c.email_origin='found') AS found, SUM(c.email_origin='pattern') AS built, SUM(c.email='') AS no_address, COALESCE(MAX(p.pattern), '') != '' AS has_format,
    SUM(c.status NOT IN ('New','Queued')) AS sent, SUM(c.status='Bounced') AS bounced, SUM(c.status='Replied') AS replied, SUM(c.status='Queued') AS queued
    FROM jobs j LEFT JOIN contacts c ON c.job_id=j.id LEFT JOIN patterns p ON p.domain=j.domain AND j.domain != '' GROUP BY j.id ORDER BY j.id DESC LIMIT 30`).all();
  // A job that shows as ready but nothing can be sent: every person without an address and no format to build one.
  for (const j of jobs) j.no_sendable = j.people > 0 && j.no_address === j.people && !j.has_format && j.status === 'ready';
  const due = await q(env, "SELECT COUNT(*) AS n FROM contacts WHERE status='Sent' AND followup_at<=?", nowIso()).first();
  const { results: open } = await env.DB.prepare("SELECT title FROM suggestions WHERE status IN ('open','dismissed') ORDER BY id DESC LIMIT 20").all();
  const key = await hunterKey(env);
  return json(200, {
    last_24h: await totals(ago(1)), last_7d: await totals(ago(7)), domains, by_kind, jobs, followups_due: due.n,
    recent_suggestion_titles: open.map(s => s.title), hunter: key ? await hunterAccount(key) : null,
    outcomes: await q(env, `SELECT COUNT(DISTINCT lower(email)) AS unique_people, COUNT(DISTINCT CASE WHEN reply_type IN (${GOOD_REPLIES}) THEN lower(email) END) AS good,
      COALESCE(SUM(reply_type='unsubscribe'),0) AS unsubscribed FROM contacts WHERE sent_at IS NOT NULL`).first(),
    runs_30d: (await q(env, 'SELECT kind, COUNT(*) AS started, SUM(ok=0) AS failed FROM runs WHERE at > ? GROUP BY kind', ago(30)).all()).results,
    background_error: (await env.DB.prepare('SELECT tick_error FROM auth WHERE id=1').first())?.tick_error || '',
    app: await appReport(env),
  });
});

// Everything besides email numbers, so the review can spot gaps between parts of the app (People companies never emailed,
// good opportunities with no job, replies left unmarked, research that never finished, an unfinished profile).
async function appReport(env) {
  const ago = days => new Date(Date.now() - days * 86400000).toISOString();
  const n = await q(env, `SELECT
    (SELECT COUNT(*) FROM people) AS p_total, (SELECT COUNT(*) FROM people WHERE status='new') AS p_new,
    (SELECT COUNT(*) FROM people WHERE status='sent') AS p_sent, (SELECT COUNT(*) FROM people WHERE status='accepted') AS p_accepted,
    (SELECT COUNT(*) FROM people WHERE status='skipped') AS p_skipped, (SELECT COUNT(*) FROM people WHERE created_at > ?1) AS p_added,
    (SELECT COUNT(*) FROM leads WHERE created_at > ?1) AS l_found, (SELECT COUNT(*) FROM leads WHERE created_at > ?1 AND status='job') AS l_jobs,
    (SELECT COUNT(*) FROM leads WHERE created_at > ?1 AND status='open' AND fit >= ?3) AS l_open,
    (SELECT COUNT(*) FROM opportunities) AS o_total, (SELECT COUNT(*) FROM opportunities WHERE job_id IS NOT NULL) AS o_job,
    (SELECT COUNT(*) FROM opportunities WHERE job_id IS NULL AND fit >= ?3 AND state!='dismissed') AS o_fit,
    (SELECT COUNT(*) FROM opportunities WHERE state='dismissed') AS o_dismissed,
    (SELECT COUNT(*) FROM posts WHERE created_at > ?2 AND status='draft') AS po_draft, (SELECT COUNT(*) FROM posts WHERE created_at > ?2 AND status='posted') AS po_posted,
    (SELECT COUNT(*) FROM posts WHERE created_at > ?2 AND status='skipped') AS po_skipped,
    (SELECT COUNT(*) FROM contacts WHERE status='Replied' AND COALESCE(reply_type,'')='') AS unmarked`, ago(7), ago(28), LEAD_MIN_FIT).first();
  const { results: noJob } = await env.DB.prepare(`SELECT DISTINCT company FROM people p WHERE NOT EXISTS
    (SELECT 1 FROM jobs j WHERE lower(trim(j.company))=lower(trim(p.company))) ORDER BY company LIMIT 20`).all();
  const { results: stuck } = await q(env, "SELECT id, company, research_at FROM jobs WHERE status='researching' AND research_at < ?", ago(2 / 24)).all();
  const prof = await env.DB.prepare("SELECT location, work_auth, resume_b64!='' AS resume FROM profile WHERE id=1").first() || {};
  return {
    people: { total: n.p_total, new: n.p_new, sent: n.p_sent, accepted: n.p_accepted, skipped: n.p_skipped, added_7d: n.p_added },
    people_companies_without_job: noJob.map(r => r.company),
    leads_7d: { found: n.l_found, became_jobs: n.l_jobs, open_fit_60: n.l_open },
    opportunities: { total: n.o_total, with_job: n.o_job, fit_60_without_job: n.o_fit, dismissed: n.o_dismissed },
    posts_28d: { draft: n.po_draft, posted: n.po_posted, skipped: n.po_skipped },
    replies_unmarked: n.unmarked,
    research_stuck: stuck,
    profile_missing: ['location', 'work_auth', 'resume'].filter(k => !prof[k]),
  };
}

// Up to 5 suggestions; each run replaces the previous ones. Actions come from a fixed menu and run only on Apply,
// except stop_queue marked auto: stopping only reduces sending, so the review may do it itself and say so.
on('POST', '/api/agent/suggestions', async ({ env, body }) => {
  if (!Array.isArray(body.suggestions)) fail(400, 'suggestions must be a list');
  const pr = clean(body.pr_url, 200);
  if (pr && !/^https:\/\/github\.com\/akv-iu\/outreach-lite\/pull\/\d+$/.test(pr)) fail(400, 'pr_url must be a pull request on akv-iu/outreach-lite');
  const rows = body.suggestions.slice(0, 5).map(s => {
    const title = clean(s?.title, 160), detail = clean(s?.detail, 2000);
    if (!title) fail(400, 'Each suggestion needs a title');
    const a = s.action;
    if (s.auto && a?.type !== 'stop_queue') fail(400, 'Only stop_queue can be auto; everything else waits for Apply');
    if (!a) return [title, detail, ''];
    if (!SUGGESTION_ACTIONS.includes(a.type)) fail(400, `Unknown action "${a.type}". Use one of: ${SUGGESTION_ACTIONS.join(', ')}`);
    if (a.type === 'resume_domain') {
      const domain = String(a.domain || '').toLowerCase();
      if (!isDomain(domain)) fail(400, 'resume_domain needs a domain');
      return [title, detail, JSON.stringify({ type: a.type, domain })];
    }
    if (!Number.isInteger(Number(a.job_id))) fail(400, `${a.type} needs a job_id`);
    if (s.auto) return [title, detail, JSON.stringify({ type: a.type, job_id: Number(a.job_id) }), 'done'];
    return [title, detail, JSON.stringify({ type: a.type, job_id: Number(a.job_id) })];
  });
  for (const r of rows) if (r[3]) await stopQueue(env, JSON.parse(r[2]).job_id);
  await env.DB.batch([q(env, "UPDATE suggestions SET status='old' WHERE status IN ('open','done')"),
    ...rows.map(([t, d, a, st = 'open']) => q(env, 'INSERT INTO suggestions(title,detail,action,status) VALUES(?,?,?,?)', t, d, a, st)),
    q(env, 'UPDATE auth SET review_summary=?, fixes_pr_url=CASE WHEN ?=\'\' THEN fixes_pr_url ELSE ? END WHERE id=1', clean(body.summary, 300), pr, pr)]);
  return json(200, { ok: true, posted: rows.length });
});

on('POST', '/api/agent/jobs/:id/fail', async ({ env, id, body }) => {
  await getJob(env, id);
  await q(env, "UPDATE jobs SET status='failed', error=? WHERE id=?", clean(body.error, 1000) || 'Research failed', id).run();
  return ok();
});

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path.startsWith('/api/agent/')) {
        const agent = String(env.AGENT_TOKEN ?? '').trim();
        if (!agent || req.headers.get('authorization') !== `Bearer ${agent}`) fail(401, 'Bad agent token');
      } else if (path.startsWith('/api/') && !await signedIn(env, req)) fail(401, 'Sign in with Google');
      const route = routes.find(([m, re]) => m === req.method && re.test(path));
      if (!route) return json(404, { error: 'Not found' });
      let body = {};
      if (req.method === 'POST') {
        if (!req.headers.get('content-type')?.startsWith('application/json')) fail(415, 'JSON required');
        body = await req.json().catch(() => fail(400, 'Bad JSON'));
      }
      return await route[2]({ req, env, url, body, id: Number(path.match(route[1])[1]) });
    } catch (e) {
      return json(e.status || 400, { error: e.message });
    }
  },
  async scheduled(event, env) {
    if (event.cron === REVIEW_CRON) await startReview(env).catch(() => {}); // 15:00 UTC: 8:00 MST, 9:00 MDT
    else if (event.cron === LEADS_CRON) { // 10:00 UTC (3:00 MST, 4:00 MDT): leads and people daily, post drafts on Sundays (UTC)
      const runs = ['leads', 'people', ...(new Date(event.scheduledTime ?? Date.now()).getUTCDay() === 0 ? ['posts'] : [])];
      for (const r of runs) await startRoutine(env, r).catch(() => {});
    }
    else if (event.cron === WEEKLY_CRON) await startRoutine(env, 'weekly').catch(() => {});
    else await tick(env);
  },
};
