// Outreach Lite Worker: static dashboard is served from public/ by Cloudflare; everything else lands here.
import { HttpError, loginUrl, exchangeCode, accessToken, gmailSend, gmailReply, gmailThread, gmailHeaders } from './google.js';
import { clean, httpUrl, isEmail, isDomain, isValidPattern, emailFromPattern, validateResults, TEMPLATE_FIELDS,
  fillTemplate, hasPlaceholder, buildMime, classifyThread } from './lib.js';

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
  await env.DB.prepare(`INSERT INTO auth(id,email,refresh_token,access_token,expires_at) VALUES(1,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET email=excluded.email, refresh_token=excluded.refresh_token, access_token=excluded.access_token, expires_at=excluded.expires_at`)
    .bind(t.email, t.refresh_token, t.access_token, Date.now() + t.expires_in * 1000).run();
  const exp = String(Date.now() + 7 * 86400000);
  const h = new Headers({ Location: '/' });
  h.append('Set-Cookie', `s=${exp}.${await hmac(env, exp)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800`);
  h.append('Set-Cookie', 'st=; Path=/auth; Max-Age=0');
  return new Response(null, { status: 302, headers: h });
});

on('GET', '/api/me', async ({ env }) => json(200, { email: (await env.DB.prepare('SELECT email FROM auth WHERE id=1').first())?.email || '' }));

// ---------- jobs, patterns, profile ----------
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const ok = () => json(200, { ok: true });
const STATUSES = ['New', 'Sent', 'Replied', 'Bounced', 'Closed'];
const getJob = async (env, id) => (await q(env, 'SELECT * FROM jobs WHERE id=?', id).first()) || fail(404, 'Unknown job');

// Secrets are often pasted with a trailing newline or (from PowerShell) a BOM; trim() strips both.
const secret = v => String(v ?? '').trim();

async function fireRoutine(env, id) {
  const url = secret(env.ROUTINE_FIRE_URL), token = secret(env.ROUTINE_TOKEN);
  if (!url || !token) {
    return q(env, "UPDATE jobs SET status='failed', error='Routine not configured' WHERE id=?", id).run();
  }
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'experimental-cc-routine-2026-04-01', 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: `job_id=${id}` }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) return q(env, "UPDATE jobs SET status='failed', error=? WHERE id=?", 'Routine fire failed: ' + (d.error?.message || r.status), id).run();
  return q(env, "UPDATE jobs SET status='researching', error='', session_url=? WHERE id=?", d.claude_code_session_url || '', id).run();
}

// Fill addresses for every unsent contact at this domain, once its pattern is approved.
async function fillEmails(env, domain) {
  const p = await q(env, 'SELECT pattern FROM patterns WHERE domain=? AND approved_at IS NOT NULL', domain).first();
  if (!p) return;
  const { results } = await q(env, `SELECT c.id, c.name FROM contacts c JOIN jobs j ON j.id=c.job_id
    WHERE j.domain=? AND c.status='New' AND c.email_origin NOT IN ('found','manual')`, domain).all();
  if (!results.length) return;
  await env.DB.batch(results.map(c => {
    const email = emailFromPattern(c.name, p.pattern, domain);
    return q(env, 'UPDATE contacts SET email=?, email_origin=? WHERE id=?', email, email ? 'pattern' : '', c.id);
  }));
}

on('GET', '/api/jobs', async ({ env }) => json(200, (await env.DB.prepare(`SELECT id, title, company, status, created_at,
  (SELECT COUNT(*) FROM contacts c WHERE c.job_id=j.id) AS contacts,
  (SELECT COUNT(*) FROM contacts c WHERE c.job_id=j.id AND c.status!='New') AS sent,
  (SELECT COUNT(*) FROM contacts c WHERE c.job_id=j.id AND c.status='Replied') AS replied
  FROM jobs j ORDER BY id DESC`).all()).results));

on('POST', '/api/jobs', async ({ env, body }) => {
  const title = clean(body.title, 300), company = clean(body.company, 200);
  if (!title || !company) fail(400, 'Title and company required');
  const r = await q(env, 'INSERT INTO jobs(title,company,url,description,page_text) VALUES(?,?,?,?,?)',
    title, company, httpUrl(body.url), clean(body.description, 30000), clean(body.page_text, 30000)).run();
  const id = r.meta.last_row_id;
  await fireRoutine(env, id);
  return json(201, { id });
});

on('GET', '/api/jobs/:id', async ({ env, id }) => {
  const { page_text, ...job } = await getJob(env, id);
  const pattern = job.domain ? await q(env, 'SELECT * FROM patterns WHERE domain=?', job.domain).first() : null;
  const { results: contacts } = await q(env, `SELECT c.*, (c.email!='' AND EXISTS(SELECT 1 FROM contacts o
    WHERE o.email=c.email AND o.id!=c.id AND o.status!='New')) AS suppressed
    FROM contacts c WHERE c.job_id=? ORDER BY c.kind, c.id`, id).all();
  return json(200, { job, pattern, contacts });
});

on('POST', '/api/jobs/:id/retry', async ({ env, id }) => { await getJob(env, id); await fireRoutine(env, id); return ok(); });

on('POST', '/api/jobs/:id/templates', async ({ env, id, body }) => {
  await getJob(env, id);
  await q(env, `UPDATE jobs SET ${TEMPLATE_FIELDS.map(f => f + '=?').join(',')} WHERE id=?`, ...TEMPLATE_FIELDS.map(f => clean(body[f], 10000)), id).run();
  return ok();
});

on('POST', '/api/patterns', async ({ env, body }) => {
  const domain = clean(body.domain, 200).toLowerCase(), pattern = clean(body.pattern, 100).toLowerCase();
  if (!isDomain(domain)) fail(400, 'Domain must look like example.com');
  if (!isValidPattern(pattern)) fail(400, 'Format must use {first} {last} {f} {l}, e.g. {first}.{last}');
  await getJob(env, Number(body.job_id));
  await env.DB.batch([
    q(env, `INSERT INTO patterns(domain,pattern,approved_at) VALUES(?,?,?)
      ON CONFLICT(domain) DO UPDATE SET pattern=excluded.pattern, approved_at=excluded.approved_at`, domain, pattern, new Date().toISOString()),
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
  await q(env, 'UPDATE contacts SET status=?, email=?, email_origin=? WHERE id=?', status, email, email_origin, id).run();
  return ok();
});

const PROFILE_FIELDS = ['github_url', 'linkedin_url', 'notes', 'signature_name', 'location'];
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
  const cacheKey = domain + '|' + department;
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const hit = await q(env, 'SELECT body FROM hunter_cache WHERE key=? AND fetched_at>?', cacheKey, since).first();
  if (hit) return json(200, { cached: true, ...JSON.parse(hit.body) });
  const key = await hunterKey(env);
  if (!key) return json(200, { skipped: 'No Hunter key saved in Profile' });
  const r = await hunterGet(key, `domain-search?domain=${domain}&limit=10${department ? '&department=' + department : ''}`);
  if (!r.ok) return json(200, { skipped: SKIP_REASON[r.status] || `Hunter answered ${r.status}` });
  const text = await r.text();
  await q(env, `INSERT INTO hunter_cache(key,body,fetched_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET body=excluded.body, fetched_at=excluded.fetched_at`, cacheKey, text, nowIso()).run();
  return json(200, JSON.parse(text));
});

// ---------- Gmail: send, follow-up, sync ----------
const nowIso = () => new Date().toISOString();
async function sender(env) {
  const a = (await env.DB.prepare('SELECT email FROM auth WHERE id=1').first()) || fail(401, 'Sign in with Google again');
  const p = (await env.DB.prepare('SELECT signature_name, resume_name, resume_b64 FROM profile WHERE id=1').first()) || {};
  return { email: a.email, from: p.signature_name ? `${p.signature_name.replace(/[<>"\r\n]/g, '')} <${a.email}>` : a.email, profile: p };
}
function filled(job, c, field) {
  const v = fillTemplate(job[`${c.kind}_${field}`], c.name);
  if (!v) fail(400, `The ${c.kind} ${field} is empty`);
  if (hasPlaceholder(v)) fail(400, `The ${c.kind} ${field} still has a {placeholder}`);
  return v;
}

on('POST', '/api/contacts/:id/send', async ({ env, id }) => {
  const c = (await q(env, `SELECT c.*, (c.email!='' AND EXISTS(SELECT 1 FROM contacts o WHERE o.email=c.email AND o.id!=c.id AND o.status!='New')) AS suppressed
    FROM contacts c WHERE c.id=?`, id).first()) || fail(404, 'Unknown contact');
  if (c.status !== 'New') fail(409, 'Already sent');
  if (!c.email) fail(400, 'No email address yet');
  if (c.suppressed) fail(409, 'Already emailed from another job');
  const job = await getJob(env, c.job_id);
  const subject = filled(job, c, 'subject'), text = filled(job, c, 'body');
  // Claim the row atomically (also re-checking "emailed from another job") so double clicks or two tabs can't send twice.
  const claimed = await q(env, `UPDATE contacts SET status='Sending' WHERE id=? AND status='New'
    AND NOT EXISTS(SELECT 1 FROM contacts o WHERE o.email=contacts.email AND o.id!=contacts.id AND o.status!='New')`, id).run();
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
    return ok();
  } catch (e) {
    await releaseOrKeep(env, id, phase, e, "status='New'");
    throw e;
  }
});

// Release a claim only when nothing could have gone out: failed before sending, or Gmail answered with an error.
// Otherwise (network drop mid-send, or saving failed after Gmail accepted) keep the claim so it can't be sent twice.
async function releaseOrKeep(env, id, phase, e, release) {
  const definite = phase === 'before' || (phase === 'sending' && e instanceof HttpError);
  if (definite) return q(env, `UPDATE contacts SET ${release}, send_error=? WHERE id=?`, e.message, id).run().catch(() => {});
  return q(env, 'UPDATE contacts SET send_error=? WHERE id=?', 'May have been sent; check Gmail Sent, then set the status: ' + e.message, id).run().catch(() => {});
}

on('GET', '/api/followups', async ({ env }) => {
  const { results } = await q(env, `SELECT c.id, c.name, c.email, c.kind, c.job_id, c.followup_at, j.title, j.company, j.recruiter_followup, j.engineer_followup
    FROM contacts c JOIN jobs j ON j.id=c.job_id
    WHERE c.status='Sent' AND c.followed_up_at IS NULL AND c.followup_at<=? ORDER BY c.followup_at`, nowIso()).all();
  return json(200, results.map(r => ({ id: r.id, name: r.name, email: r.email, job_id: r.job_id, title: r.title, company: r.company,
    text: fillTemplate(r[`${r.kind}_followup`], r.name) })));
});

on('POST', '/api/contacts/:id/followup', async ({ env, id }) => {
  const c = (await q(env, 'SELECT * FROM contacts WHERE id=?', id).first()) || fail(404, 'Unknown contact');
  if (c.status !== 'Sent' || c.followed_up_at || !c.followup_at || c.followup_at > nowIso()) fail(409, 'Not due for a follow-up');
  const job = await getJob(env, c.job_id);
  const text = filled(job, c, 'followup');
  const s = await sender(env);
  const tok = await accessToken(env);
  // Re-check the thread right now: never follow up on someone who replied or bounced since the last sync.
  const outcome = classifyThread(await gmailThread(tok, c.gmail_thread_id), s.email);
  if (outcome) {
    await q(env, 'UPDATE contacts SET status=?, checked_at=? WHERE id=?', outcome, nowIso(), id).run();
    fail(409, `Not sending: ${c.name} ${outcome === 'Replied' ? 'already replied' : 'bounced'}`);
  }
  const claimed = await q(env, "UPDATE contacts SET followed_up_at='sending' WHERE id=? AND status='Sent' AND followed_up_at IS NULL", id).run();
  if (!claimed.meta.changes) fail(409, 'Already sending');
  let phase = 'before';
  try {
    const orig = await gmailHeaders(tok, c.gmail_message_id);
    const subject = /^re:/i.test(orig.subject) ? orig.subject : `Re: ${orig.subject}`;
    const mime = buildMime({ from: s.from, to: c.email, subject, text, inReplyTo: orig.messageId });
    phase = 'sending';
    await gmailReply(tok, mime, c.gmail_thread_id);
    phase = 'sent';
    await q(env, "UPDATE contacts SET followed_up_at=?, send_error='' WHERE id=?", nowIso(), id).run();
    return ok();
  } catch (e) {
    await releaseOrKeep(env, id, phase, e, 'followed_up_at=NULL');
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
  const threads = await Promise.all(results.map(c => gmailThread(tok, c.gmail_thread_id).catch(e => { if (e.status === 401) throw e; return null; })));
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

// ---------- agent API (routine) — read job/profile, write results; never sends email ----------
on('GET', '/api/agent/jobs/:id', async ({ env, id }) => json(200, {
  job: await getJob(env, id),
  profile: (await env.DB.prepare(`SELECT ${PROFILE_FIELDS.join(',')}, resume_name, resume_b64 FROM profile WHERE id=1`).first()) || {},
}));

on('POST', '/api/agent/jobs/:id/results', async ({ env, id, body }) => {
  await getJob(env, id);
  const r = validateResults(body);
  const stmts = [q(env, "UPDATE jobs SET domain=?, size_mode=?, status='ready', error='' WHERE id=?", r.domain, r.size_mode, id),
    // Templates freeze once any send for this job has started; the check lives inside the UPDATE so it can't race a send.
    q(env, `UPDATE jobs SET ${TEMPLATE_FIELDS.map(f => f + '=?').join(',')} WHERE id=?
      AND NOT EXISTS(SELECT 1 FROM contacts WHERE job_id=jobs.id AND status!='New')`, ...TEMPLATE_FIELDS.map(f => r.templates[f]), id)];
  if (r.pattern) stmts.push(q(env, `INSERT INTO patterns(domain,pattern,evidence) VALUES(?,?,?)
    ON CONFLICT(domain) DO UPDATE SET pattern=excluded.pattern, evidence=excluded.evidence WHERE patterns.approved_at IS NULL`,
    r.domain, r.pattern.pattern, r.pattern.evidence));
  // One row per person per job: re-runs and second sources often give the same name with a slightly different URL.
  for (const c of r.contacts) stmts.push(q(env, `INSERT OR IGNORE INTO contacts(job_id,kind,name,role,employer,source,reason,location,email,email_origin)
    SELECT ?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM contacts WHERE job_id=? AND lower(trim(name))=lower(trim(?)))`,
    id, c.kind, c.name, c.role, c.employer, c.source, c.reason, c.location, c.email, c.email ? 'found' : '', id, c.name));
  await env.DB.batch(stmts);
  await fillEmails(env, r.domain);
  return json(200, { ok: true, contacts: r.contacts.length });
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
};
