// Route-level checks: real worker.js against an in-memory SQLite stand-in for D1, with Google/Gmail mocked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.js';

function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  // queries: D1 allows 50 per Worker run on the free plan. onRun: lets a test act between two statements.
  const hooks = { failRun: null, override: null, onRun: null, queries: 0 };
  const io = () => new Promise(r => setTimeout(r, 1)); // D1 is a network call; let concurrent requests interleave
  const stmt = (sql, args = []) => ({
    sql, bind: (...a) => stmt(sql, a),
    first: async () => { await io(); hooks.queries++; const o = hooks.override?.(sql); return o ? o.value : db.prepare(sql).get(...args) ?? null; },
    all: async () => { await io(); hooks.queries++; return { results: db.prepare(sql).all(...args) }; },
    run: async () => {
      await io();
      hooks.queries++;
      hooks.onRun?.(sql);
      if (hooks.failRun?.test(sql)) { hooks.failRun = null; throw new Error('D1 unavailable'); }
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  return { db, hooks, prepare: sql => stmt(sql), batch: async list => { const out = []; for (const s of list) out.push(/^\s*SELECT/i.test(s.sql) ? await s.all() : await s.run()); return out; } };
}

const OWNER = 'me@gmail.com';
function setup({ thread = { messages: [] }, threadStatus = 200 } = {}) {
  const DB = fakeD1();
  const env = { DB, SESSION_KEY: 'k', AGENT_TOKEN: 'agent', OWNER_EMAIL: OWNER, GOOGLE_CLIENT_ID: 'c', APP_URL: 'https://app' };
  DB.db.prepare('INSERT INTO auth(id,email,refresh_token,access_token,expires_at) VALUES(1,?,?,?,?)').run(OWNER, 'r', 'at', Date.now() + 3600e3);
  const tpl = ['Hi {first_name}', 'Body {first_name}', 'Eng {first_name}', 'Eng body', 'Following up', 'Following up'];
  const job = () => Number(DB.db.prepare(`INSERT INTO jobs(title,company,domain,status,recruiter_subject,recruiter_body,engineer_subject,engineer_body,recruiter_followup,engineer_followup)
    VALUES('T','Co','co.com','ready',?,?,?,?,?,?)`).run(...tpl).lastInsertRowid);
  const contact = (jobId, extra = {}) => {
    const c = { kind: 'recruiter', name: 'Jane Doe', role: 'R', employer: 'Co', source: 'https://x.com/' + Math.random(), reason: 'r', email: 'jane@co.com', status: 'New', ...extra };
    const cols = Object.keys(c);
    return Number(DB.db.prepare(`INSERT INTO contacts(job_id,${cols.join(',')}) VALUES(?,${cols.map(() => '?').join(',')})`).run(jobId, ...Object.values(c)).lastInsertRowid);
  };
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    url = String(url); calls.push(url);
    const ok = v => new Response(JSON.stringify(v), { status: 200 });
    if (url.includes('/threads/')) return new Response(JSON.stringify(thread), { status: threadStatus });
    if (url.includes('/messages/send')) return ok({ id: 'm' + calls.length, threadId: 't1' });
    if (url.includes('/profile') || url.includes('/history?')) return ok({ historyId: '1' });
    if (url.startsWith('https://cloudflare-dns.com/')) return ok({});
    if (url.includes('format=metadata')) return ok({ payload: { headers: [{ name: 'Message-ID', value: '<a@b>' }, { name: 'Subject', value: 'Hi Jane' }] } });
    return new Response('{}', { status: 404 });
  };
  const exp = String(Date.now() + 3600e3);
  const cookie = `s=${exp}.${createHmac('sha256', 'k').update(exp).digest('hex')}`;
  const post = (path, body = {}, headers = { cookie }) => worker.fetch(new Request('https://app' + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }), env);
  const row = id => DB.db.prepare('SELECT * FROM contacts WHERE id=?').get(id);
  const sends = () => calls.filter(u => u.includes('/messages/send')).length;
  const tick = () => worker.scheduled({ cron: '* * * * *' }, env, { waitUntil() {} });
  return { DB, env, cookie, job, contact, post, row, sends, calls, tick };
}
const replyThread = { messages: [{ payload: { headers: [{ name: 'From', value: OWNER }] } }, { payload: { headers: [{ name: 'From', value: 'Jane <jane@co.com>' }] } }] };

test('the same address queued in two jobs goes out once', async () => {
  const t = setup();
  const a = t.contact(t.job(), { status: 'Queued' }), b = t.contact(t.job(), { status: 'Queued' });
  for (let i = 0; i < 3; i++) await t.tick();
  assert.equal(t.sends(), 1);
  assert.equal(t.row(a).status, 'Sent');
  assert.match(t.row(b).send_error, /another job/);
});

test('two background runs at once send one email, not two', async () => {
  const t = setup();
  const j = t.job();
  t.contact(j, { email: 'a@one.com', email_origin: 'found', status: 'Queued' });
  t.contact(j, { email: 'b@two.com', email_origin: 'found', status: 'Queued' });
  await Promise.all([t.tick(), t.tick()]);
  assert.equal(t.sends(), 1);
});

test('if saving fails after Gmail accepted, the contact is not sendable again', async () => {
  const t = setup();
  const a = t.contact(t.job(), { status: 'Queued' });
  t.DB.hooks.failRun = /status='Sent'/;
  await t.tick();
  assert.equal(t.row(a).status, 'Sending');
  await t.tick();
  assert.equal(t.sends(), 1);
});

test('a definite Gmail rejection puts the person back with the error', async () => {
  const t = setup();
  const a = t.contact(t.job(), { status: 'Queued' });
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).includes('/messages/send') ? new Response(JSON.stringify({ error: { message: 'Invalid To header' } }), { status: 400 }) : prev(url, init);
  await t.tick();
  assert.equal(t.row(a).status, 'New');
  assert.match(t.row(a).send_error, /Invalid To header/);
});

test('a revoked Google sign-in stops background sending and keeps the queue', async () => {
  const t = setup();
  const a = t.contact(t.job(), { status: 'Queued' });
  t.DB.db.prepare('UPDATE auth SET access_token=?, expires_at=0').run('');
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  await t.tick();
  assert.equal(t.row(a).status, 'Queued');
  assert.match(t.DB.db.prepare('SELECT tick_error FROM auth').get().tick_error, /Sign in with Google/);
});

test('the old one-click send endpoint is gone, so an old open tab cannot skip the guardrails', async () => {
  const t = setup();
  const a = t.contact(t.job());
  assert.equal((await t.post(`/api/contacts/${a}/send`)).status, 404);
  assert.equal(t.sends(), 0);
});

test('Stop wins even if the background run already picked the person', async () => {
  const t = setup();
  const j = t.job();
  const a = t.contact(j, { status: 'Queued' });
  t.DB.hooks.onRun = sql => { if (/SET status='Sending'/.test(sql)) t.DB.db.prepare("UPDATE contacts SET status='New' WHERE job_id=?").run(j); };
  await t.tick();
  assert.equal(t.sends(), 0);
  assert.equal(t.row(a).status, 'New');
});

test('a template that breaks after queueing sends nothing and shows why', async () => {
  const t = setup();
  const j = t.job();
  const a = t.contact(j, { status: 'Queued' });
  t.DB.db.prepare("UPDATE jobs SET recruiter_body='Hi {first_name} at {company}' WHERE id=?").run(j);
  await t.tick();
  assert.equal(t.row(a).status, 'New');
  assert.match(t.row(a).send_error, /placeholder/);
});

test('changing a format rebuilds queued addresses and takes them out of the queue', async () => {
  const t = setup();
  const j = t.job();
  const a = t.contact(j, { email: 'jane@co.com', email_origin: 'pattern', status: 'Queued' });
  assert.equal((await t.post('/api/patterns', { job_id: j, domain: 'co.com', pattern: '{first}.{last}' })).status, 200);
  assert.deepEqual([t.row(a).email, t.row(a).status], ['jane.doe@co.com', 'New']);
});

test('people at paused companies never block sends to other companies', async () => {
  const t = setup();
  const j = t.job();
  [1, 2].forEach(i => t.contact(j, { email: `gone${i}@stuck.com`, status: 'Bounced', sent_at: new Date().toISOString() }));
  for (let i = 0; i < 120; i++) t.contact(j, { email: `p${i}@stuck.com`, email_origin: 'found', status: 'Queued' });
  const ok = t.contact(j, { email: 'x@fine.com', email_origin: 'found', status: 'Queued' });
  await t.tick();
  assert.equal(t.row(ok).status, 'Sent');
});

test('follow-up is refused when the person already replied', async () => {
  const t = setup({ thread: replyThread });
  const a = t.contact(t.job(), { status: 'Sent', gmail_message_id: 'm', gmail_thread_id: 't1', sent_at: '2026-01-01', followup_at: '2026-01-08' });
  const r = await t.post(`/api/contacts/${a}/followup`);
  assert.equal(r.status, 409);
  assert.equal(t.sends(), 0);
  assert.equal(t.row(a).status, 'Replied');
  assert.equal(t.row(a).followed_up_at, null);
});

test('follow-up goes out as a reply when nobody answered', async () => {
  const t = setup({ thread: { messages: [{ payload: { headers: [{ name: 'From', value: OWNER }] } }] } });
  const a = t.contact(t.job(), { status: 'Sent', gmail_message_id: 'm', gmail_thread_id: 't1', sent_at: '2026-01-01', followup_at: '2026-01-08' });
  assert.equal((await t.post(`/api/contacts/${a}/followup`)).status, 200);
  assert.equal(t.sends(), 1);
  assert.ok(t.row(a).followed_up_at > '2026');
});

test('sync reports revoked Gmail access and records nothing', async () => {
  const t = setup({ threadStatus: 401 });
  const a = t.contact(t.job(), { status: 'Sent', gmail_thread_id: 't1' });
  const r = await t.post('/api/sync');
  assert.equal(r.status, 401);
  assert.match((await r.json()).error, /Sign in with Google again/);
  assert.equal(t.row(a).checked_at, null);
});

const slowDown = (status = 429) => new Response(JSON.stringify({ error: { message: "Quota exceeded for quota metric 'Total Query Cost' and limit 'Units per minute per user'" } }), { status });

test('when Gmail says slow down, the email stays queued and goes out on a later run', async () => {
  const t = setup();
  const a = t.contact(t.job(), { status: 'Queued' });
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).includes('/messages/send') ? slowDown() : prev(url, init);
  await t.tick();
  assert.equal(t.row(a).status, 'Queued');
  assert.match(t.DB.db.prepare('SELECT tick_error FROM auth').get().tick_error, /Gmail is busy/);
  globalThis.fetch = prev;
  await t.tick();
  assert.equal(t.row(a).status, 'Sent');
  assert.equal(t.row(a).send_error, '');
});

test('a follow-up Gmail refuses for speed stays due and says to try again in a minute', async () => {
  const t = setup({ thread: { messages: [{ payload: { headers: [{ name: 'From', value: OWNER }] } }] } });
  const a = t.contact(t.job(), { status: 'Sent', gmail_message_id: 'm', gmail_thread_id: 't1', sent_at: '2026-01-01', followup_at: '2026-01-08' });
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).includes('/messages/send') ? slowDown(403) : prev(url, init);
  const r = await t.post(`/api/contacts/${a}/followup`);
  assert.equal(r.status, 429);
  assert.match((await r.json()).error, /try again in a minute/);
  assert.equal(t.row(a).followup_at, '2026-01-08');
});

test('the reply check reads at most 10 Gmail threads at a time', async () => {
  const t = setup();
  const j = t.job();
  for (let i = 0; i < 25; i++) t.contact(j, { email: `p${i}@co.com`, status: 'Sent', gmail_thread_id: 't' + i });
  const prev = globalThis.fetch;
  let open = 0, most = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('/threads/')) return prev(url, init);
    most = Math.max(most, ++open);
    await new Promise(r => setTimeout(r, 5));
    open--;
    return prev(url, init);
  };
  const r = await (await t.post('/api/sync')).json();
  assert.equal(r.checked, 25);
  assert.equal(most, 10);
});

test('work authorization is saved from Profile and every research run reads it', async () => {
  const t = setup();
  const get = path => worker.fetch(new Request('https://app' + path, { headers: { cookie: t.cookie } }), t.env).then(r => r.json());
  const agent = path => worker.fetch(new Request('https://app' + path, { headers: { authorization: 'Bearer agent' } }), t.env).then(async r => ({ body: await r.json() }));
  assert.equal((await get('/api/profile')).work_auth, '');
  assert.equal((await t.post('/api/profile', { work_auth: 'F-1 OPT, needs H-1B sponsorship later' })).status, 200);
  assert.equal((await get('/api/profile')).work_auth, 'F-1 OPT, needs H-1B sponsorship later');
  assert.equal((await agent('/api/agent/profile')).body.work_auth, 'F-1 OPT, needs H-1B sponsorship later'); // leads, people, opportunities
  assert.equal((await agent(`/api/agent/jobs/${t.job()}`)).body.profile.work_auth, 'F-1 OPT, needs H-1B sponsorship later'); // job research
});

test('profile stores where the user lives, and contacts keep their location', async () => {
  const t = setup();
  const get = path => worker.fetch(new Request('https://app' + path, { headers: { cookie: t.cookie } }), t.env).then(r => r.json());
  assert.equal((await t.post('/api/profile', { location: 'Provo, UT', signature_name: 'A' })).status, 200);
  assert.equal((await get('/api/profile')).location, 'Provo, UT');
  const j = t.job();
  const T = ['recruiter_subject', 'recruiter_body', 'engineer_subject', 'engineer_body', 'recruiter_followup', 'engineer_followup', 'value_followup', 'recruiter_linkedin', 'engineer_linkedin'];
  await t.post(`/api/agent/jobs/${j}/results`, { domain: 'co.com', size_mode: 'big', pattern: null, templates: Object.fromEntries(T.map(f => [f, 'x'])),
    contacts: [{ kind: 'engineer', name: 'Ann Lee', role: 'Engineering Manager', employer: 'Co', source: 'https://x.com/ann', reason: 'r', location: 'Lehi, UT' }] }, { authorization: 'Bearer agent' });
  assert.equal((await get(`/api/jobs/${j}`)).contacts[0].location, 'Lehi, UT');
});

test('secrets pasted with a BOM or newline still work (routine fire + agent token)', async () => {
  const t = setup();
  Object.assign(t.env, { ROUTINE_FIRE_URL: '﻿https://api.anthropic.com/v1/claude_code/routines/trig_x/fire\n', ROUTINE_TOKEN: '﻿sk-ant-tok\r\n', AGENT_TOKEN: '﻿agent\n' });
  let fired;
  globalThis.fetch = async (url, init) => { fired = { url: String(url), auth: init.headers.Authorization }; return new Response(JSON.stringify({ claude_code_session_url: 'https://claude.ai/s/1' }), { status: 200 }); };
  const j = t.job();
  const r = await t.post(`/api/jobs/${j}/retry`);
  assert.equal(r.status, 200);
  assert.deepEqual(fired, { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_x/fire', auth: 'Bearer sk-ant-tok' });
  assert.equal(t.DB.db.prepare('SELECT status FROM jobs WHERE id=?').get(j).status, 'researching');
  const a = await worker.fetch(new Request(`https://app/api/agent/jobs/${j}`, { headers: { authorization: 'Bearer agent' } }), t.env);
  assert.equal(a.status, 200);
});

test('routine results never replace templates once a send started, even if the check races', async () => {
  const t = setup();
  const j = t.job();
  t.contact(j, { status: 'Sending' });
  t.DB.hooks.override = sql => (/SELECT 1 FROM contacts WHERE job_id=\? AND status!='New'/.test(sql) ? { value: null } : null);
  const T = ['recruiter_subject', 'recruiter_body', 'engineer_subject', 'engineer_body', 'recruiter_followup', 'engineer_followup', 'value_followup', 'recruiter_linkedin', 'engineer_linkedin'];
  const r = await t.post(`/api/agent/jobs/${j}/results`, { domain: 'co.com', size_mode: 'big', pattern: null,
    templates: Object.fromEntries(T.map(f => [f, 'NEW'])), contacts: [] }, { authorization: 'Bearer agent' });
  assert.equal(r.status, 200);
  assert.equal(t.DB.db.prepare('SELECT recruiter_body FROM jobs WHERE id=?').get(j).recruiter_body, 'Body {first_name}');
});

test('jobs list counts sent and replied people per job', async () => {
  const t = setup();
  const j = t.job();
  t.contact(j); t.contact(j, { status: 'Sent' }); t.contact(j, { status: 'Replied' });
  const list = await worker.fetch(new Request('https://app/api/jobs', { headers: { cookie: t.cookie } }), t.env).then(r => r.json());
  assert.deepEqual([list[0].contacts, list[0].sent, list[0].replied], [3, 2, 1]);
});

test('jobs list gives every count and the latest reply per job, and zeros for a job with nobody', async () => {
  const t = setup();
  const empty = t.job(), j = t.job();
  t.contact(j); t.contact(j, { email: '' }); t.contact(j, { status: 'Queued' }); t.contact(j, { status: 'Bounced', sent_at: '2026-12-01' });
  t.contact(j, { status: 'Replied', name: 'Old Reply', sent_at: '2026-12-01', checked_at: '2026-12-02' });
  t.contact(j, { status: 'Replied', name: 'New Reply', kind: 'engineer', gmail_thread_id: 'th', sent_at: '2026-12-03' });
  const list = await worker.fetch(new Request('https://app/api/jobs', { headers: { cookie: t.cookie } }), t.env).then(r => r.json());
  const got = id => { const x = list.find(l => l.id === id); return [x.contacts, x.sent, x.replied, x.queued, x.ready_to_send, x.reply]; };
  assert.deepEqual(got(j), [6, 3, 2, 1, 1, { name: 'New Reply', kind: 'engineer', thread: 'th', at: '2026-12-03' }]);
  assert.deepEqual(got(empty), [0, 0, 0, 0, 0, null]);
  assert.deepEqual(list.map(l => l.id), [j, empty]);
});

test('a re-run does not add the same person twice to a job', async () => {
  const t = setup();
  const j = t.job();
  t.contact(j, { name: 'Aayush Shah', source: 'https://www.linkedin.com/in/aayushshah15/' });
  const T = ['recruiter_subject', 'recruiter_body', 'engineer_subject', 'engineer_body', 'recruiter_followup', 'engineer_followup', 'value_followup', 'recruiter_linkedin', 'engineer_linkedin'];
  const person = (name, source) => ({ kind: 'engineer', name, role: 'CTO', employer: 'Co', source, reason: 'r', location: '' });
  await t.post(`/api/agent/jobs/${j}/results`, { domain: 'co.com', size_mode: 'startup', pattern: null, templates: Object.fromEntries(T.map(f => [f, 'x'])),
    contacts: [person('aayush shah', 'https://www.linkedin.com/in/aayushshah15'), person('Paul Bardea', 'https://www.linkedin.com/in/pbardea/')] }, { authorization: 'Bearer agent' });
  assert.deepEqual(t.DB.db.prepare('SELECT name FROM contacts WHERE job_id=? ORDER BY id').all(j).map(r => r.name), ['Aayush Shah', 'Paul Bardea']);
});

// ---------- Hunter: key in the dashboard, credits shown, answers reused per company ----------
function hunterSetup({ accountStatus = 200, searchStatus = 200 } = {}) {
  const t = setup();
  const opts = { accountStatus, searchStatus };
  const hits = { account: [], search: [] };
  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    const key = init.headers?.['X-API-KEY'];
    if (url.startsWith('https://api.hunter.io/v2/account')) {
      hits.account.push(key);
      return new Response(JSON.stringify(opts.accountStatus === 200 ? { data: { email: 'sis@x.com', plan_name: 'Free', reset_date: '2026-12-29',
        requests: { credits: { used: 8, available: 60, remaining: 52 } } } } : { errors: [{ details: 'bad key' }] }), { status: opts.accountStatus });
    }
    if (url.startsWith('https://api.hunter.io/v2/domain-search')) {
      hits.search.push(url);
      return new Response(JSON.stringify(opts.searchStatus === 200 ? { data: { pattern: '{first}', accept_all: false, emails: [] } } : { errors: [{ details: 'limit' }] }), { status: opts.searchStatus });
    }
    return new Response('{}', { status: 404 });
  };
  const get = (path, headers = { cookie: t.cookie }) => worker.fetch(new Request('https://app' + path, { headers }), t.env).then(async r => ({ status: r.status, body: await r.json() }));
  const agent = path => get(path, { authorization: 'Bearer agent' });
  const agentPost = (path, body) => t.post(path, body, { authorization: 'Bearer agent' }).then(async r => ({ status: r.status, body: await r.json() }));
  return { ...t, opts, hits, get, agent, agentPost };
}

test('Hunter key is saved from the dashboard, shows credits, and is never handed back or given to research', async () => {
  const t = hunterSetup();
  const r = await t.post('/api/hunter', { key: ' sk-sister-123\n' });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).remaining, 52);
  assert.deepEqual(t.hits.account, ['sk-sister-123']);
  assert.deepEqual((await t.get('/api/hunter')).body, { configured: true, email: 'sis@x.com', plan: 'Free', used: 8, available: 60, remaining: 52, reset_date: '2026-12-29' });
  const j = t.job();
  for (const res of [await t.get('/api/profile'), await t.agent(`/api/agent/jobs/${j}`)]) assert.ok(!JSON.stringify(res.body).includes('sk-sister'));
});

test('a Hunter key that Hunter rejects is not saved', async () => {
  const t = hunterSetup();
  await t.post('/api/hunter', { key: 'good-key' });
  t.opts.accountStatus = 401;
  const r = await t.post('/api/hunter', { key: 'typo-key' });
  assert.equal(r.status, 400);
  assert.equal(t.DB.db.prepare('SELECT hunter_key FROM profile').get().hunter_key, 'good-key');
});

test('research reuses a company\'s Hunter answer instead of spending another credit', async () => {
  const t = hunterSetup();
  await t.post('/api/hunter', { key: 'k' });
  const a = await t.agent('/api/agent/hunter?domain=blacksmith.sh');
  const b = await t.agent('/api/agent/hunter?domain=blacksmith.sh');
  assert.equal(a.body.data.pattern, '{first}');
  assert.equal(b.body.data.pattern, '{first}');
  assert.equal(t.hits.search.length, 1);
  assert.match(t.hits.search[0], /domain=blacksmith\.sh&limit=10$/);
});

test('when Hunter credits run out, research is told to carry on without it, and nothing is cached', async () => {
  const t = hunterSetup({ searchStatus: 429 });
  await t.post('/api/hunter', { key: 'k' });
  assert.deepEqual((await t.agent('/api/agent/hunter?domain=co.com&department=it,hr')).body, { skipped: 'Hunter credits used up' });
  await t.agent('/api/agent/hunter?domain=co.com&department=it,hr');
  assert.equal(t.hits.search.length, 2);
});

test('approving a format that most of Hunter\'s real addresses contradict needs a confirmation', async () => {
  const t = setup();
  const j = t.job();
  const emails = [['lalatendum', 'Lalatendu', 'Mishra'], ['cbinwani', 'Chandrakant', 'Binwani'], ['tgardam', 'Tom', 'Gardam'], ['staruvai', 'Sastry', 'Taruvai'], ['jdoe', 'Jane', 'Doe']]
    .map(([v, first_name, last_name]) => ({ value: v + '@co.com', first_name, last_name }));
  t.DB.db.prepare('INSERT INTO hunter_cache(key,body,fetched_at) VALUES(?,?,?)').run('co.com|it,hr', JSON.stringify({ data: { emails } }), new Date().toISOString());
  const weak = await t.post('/api/patterns', { job_id: j, domain: 'co.com', pattern: '{first}{l}' });
  assert.equal(weak.status, 409);
  assert.match((await weak.json()).error, /1 of 5/);
  assert.equal(t.DB.db.prepare('SELECT COUNT(*) n FROM patterns').get().n, 0);
  assert.equal((await t.post('/api/patterns', { job_id: j, domain: 'co.com', pattern: '{first}{l}', force: true })).status, 200);
  assert.equal((await t.post('/api/patterns', { job_id: j, domain: 'co.com', pattern: '{f}{last}' })).status, 200);
});

test('approving a format research saved with a weak count or a conflicting source needs a confirmation', async () => {
  const t = setup();
  const j = t.job();
  const save = (matched, sample, conflicts) => t.DB.db.prepare('INSERT OR REPLACE INTO patterns(domain,pattern,evidence,matched,sample,conflicts) VALUES(?,?,?,?,?,?)')
    .run('co.com', '{first}.{last}', 'team page', matched, sample, conflicts);
  save(4, 10, '');
  const weak = await t.post('/api/patterns', { job_id: j, domain: 'co.com', pattern: '{first}.{last}' });
  assert.equal(weak.status, 409);
  assert.match((await weak.json()).error, /4 of 10/);
  save(8, 10, 'RocketReach says {f}{last} 60%');
  const conflict = await t.post('/api/patterns', { job_id: j, domain: 'co.com', pattern: '{first}.{last}' });
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json()).error, /different format/);
  assert.equal(t.DB.db.prepare('SELECT approved_at FROM patterns').get().approved_at, null);
  save(8, 10, '');
  assert.equal((await t.post('/api/patterns', { job_id: j, domain: 'co.com', pattern: '{first}.{last}' })).status, 200);
});

// ---------- background sending: queue, test batch, provider waits, pause, inbox scan ----------
function tickSetup({ mx = { 'co.com': '1 aspmx.l.google.com.' }, history = null, messages = {} } = {}) {
  const t = setup();
  const sent = [], historyUrls = [];
  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    const ok = v => new Response(JSON.stringify(v), { status: 200 });
    if (url.startsWith('https://cloudflare-dns.com/')) {
      const name = new URL(url).searchParams.get('name');
      return ok({ Answer: mx[name] ? [{ data: mx[name] }] : [] });
    }
    if (url.includes('/messages/send')) { const to = /^To: (.+)$/m.exec(String(init.body))?.[1]; sent.push(to); return ok({ id: 'm' + sent.length, threadId: 't-' + to }); }
    if (url.includes('/profile')) return ok({ historyId: '100' });
    if (url.includes('/history?')) { historyUrls.push(url); return ok(history || { historyId: '100' }); }
    const mm = /\/messages\/([^/?]+)\?format=metadata/.exec(url);
    if (mm && messages[mm[1]]) return ok(messages[mm[1]]);
    if (url.includes('/threads/')) return ok({ messages: [] });
    return new Response('{}', { status: 404 });
  };
  const tick = () => worker.scheduled({ cron: '* * * * *' }, t.env, { waitUntil() {} });
  const statusOf = id => t.row(id).status;
  const ago = min => new Date(Date.now() - min * 60000).toISOString();
  return { ...t, sent, tick, statusOf, ago, historyUrls };
}

test('queueing only takes people who can be sent, and Stop puts them back', async () => {
  const t = tickSetup();
  const j = t.job();
  const a = t.contact(j), b = t.contact(j, { email: '' }), c = t.contact(j, { email: 'x@co.com', status: 'Sent' });
  const r = await t.post(`/api/jobs/${j}/queue`, { ids: [a, b, c] });
  assert.equal((await r.json()).queued, 1);
  assert.deepEqual([a, b, c].map(t.statusOf), ['Queued', 'New', 'Sent']);
  await t.post(`/api/jobs/${j}/stop`);
  assert.equal(t.statusOf(a), 'New');
});

test('background sending: Hunter-found first, then a 3-address test of the format, then a wait sized to the mail provider', async () => {
  const t = tickSetup();
  const j = t.job();
  t.DB.db.prepare('INSERT INTO patterns(domain,pattern,approved_at) VALUES(?,?,?)').run('co.com', '{first}', t.ago(60));
  const found = [1, 2].map(i => t.contact(j, { email: `f${i}@co.com`, email_origin: 'found', status: 'Queued' }));
  const built = [1, 2, 3, 4, 5].map(i => t.contact(j, { email: `b${i}@co.com`, email_origin: 'pattern', status: 'Queued' }));
  for (let i = 0; i < 6; i++) await t.tick(); // one email per run (CPU limit)
  assert.deepEqual(t.sent, ['f1@co.com', 'f2@co.com', 'b1@co.com', 'b2@co.com', 'b3@co.com']); // then waiting on the 3-address test
  for (const id of built.slice(0, 3)) t.DB.db.prepare('UPDATE contacts SET sent_at=? WHERE id=?').run(t.ago(6), id);
  await t.tick();
  await t.tick();
  assert.deepEqual(t.sent.slice(5), ['b4@co.com', 'b5@co.com']); // Google-hosted: 5 minutes is enough
  assert.ok(found.every(id => t.statusOf(id) === 'Sent'));
});

test('Microsoft 365 companies wait 30 minutes after the test batch, because their bounces come late', async () => {
  const t = tickSetup({ mx: { 'co.com': '10 co-com.mail.protection.outlook.com.' } });
  const j = t.job();
  t.DB.db.prepare('INSERT INTO patterns(domain,pattern,approved_at) VALUES(?,?,?)').run('co.com', '{first}', t.ago(120));
  [1, 2, 3].forEach(i => t.contact(j, { email: `b${i}@co.com`, email_origin: 'pattern', status: 'Sent', sent_at: t.ago(10) }));
  const next = t.contact(j, { email: 'b4@co.com', email_origin: 'pattern', status: 'Queued' });
  await t.tick();
  assert.equal(t.statusOf(next), 'Queued');
  t.DB.db.prepare("UPDATE contacts SET sent_at=? WHERE status='Sent'").run(t.ago(31));
  await t.tick();
  assert.equal(t.statusOf(next), 'Sent');
});

test('the inbox scan catches a bounce that Gmail put in its own thread, and a reply that started a new thread', async () => {
  const meta = (from, extra = []) => ({ threadId: 'other', payload: { headers: [{ name: 'From', value: from }, ...extra] } });
  const t = tickSetup({
    history: { historyId: '103', history: [{ id: '102', messagesAdded: [{ message: { id: 'b1' } }, { message: { id: 'r1' } }] }] },
    messages: { b1: meta('Mail Delivery Subsystem <mailer-daemon@googlemail.com>', [{ name: 'X-Failed-Recipients', value: 'chad@co.com' }]),
      r1: meta('Ann Lee <ann@co.com>') },
  });
  t.DB.db.prepare("UPDATE auth SET history_id='100'").run();
  const j = t.job();
  const chad = t.contact(j, { email: 'chad@co.com', status: 'Sent', gmail_thread_id: 'tc' });
  const ann = t.contact(j, { email: 'ann@co.com', status: 'Sent', gmail_thread_id: 'ta' });
  await t.tick();
  assert.deepEqual([t.statusOf(chad), t.statusOf(ann)], ['Bounced', 'Replied']);
  assert.equal(t.DB.db.prepare('SELECT history_id FROM auth').get().history_id, '103');
  assert.ok(t.historyUrls.every(u => !u.includes('labelId'))); // archived bounces and replies count too
});

const meta = (from, extra = [], threadId = 'other') => ({ threadId, payload: { headers: [{ name: 'From', value: from }, ...extra] } });
const BOUNCE = 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>';

test('an out-of-office auto-reply is not counted as a reply', async () => {
  const t = tickSetup({
    history: { historyId: '101', history: [{ id: '101', messagesAdded: [{ message: { id: 'o1' } }] }] },
    messages: { o1: meta('Ann Lee <ann@co.com>', [{ name: 'Auto-Submitted', value: 'auto-replied' }], 'ta') },
  });
  t.DB.db.prepare("UPDATE auth SET history_id='100'").run();
  const ann = t.contact(t.job(), { email: 'ann@co.com', status: 'Sent', gmail_thread_id: 'ta' });
  await t.tick();
  assert.equal(t.statusOf(ann), 'Sent');
});

test('a deleted message does not block the inbox scan or sending', async () => {
  const t = tickSetup({
    history: { historyId: '102', history: [{ id: '101', messagesAdded: [{ message: { id: 'gone' } }] }, { id: '102', messagesAdded: [{ message: { id: 'b1' } }] }] },
    messages: { b1: meta(BOUNCE, [{ name: 'X-Failed-Recipients', value: 'chad@co.com' }]) },
  });
  t.DB.db.prepare("UPDATE auth SET history_id='100'").run();
  const j = t.job();
  const chad = t.contact(j, { email: 'chad@co.com', status: 'Sent' });
  const next = t.contact(j, { email: 'n@co.com', email_origin: 'found', status: 'Queued' });
  await t.tick();
  assert.deepEqual([t.statusOf(chad), t.statusOf(next)], ['Bounced', 'Sent']);
});

test('no email goes out while unread inbox changes might still hold bounces', async () => {
  const t = tickSetup({ history: { historyId: '200', nextPageToken: 'more', history: [{ id: '101', messagesAdded: [] }] } });
  t.DB.db.prepare("UPDATE auth SET history_id='100'").run();
  const next = t.contact(t.job(), { email: 'n@co.com', email_origin: 'found', status: 'Queued' });
  await t.tick();
  assert.equal(t.statusOf(next), 'Queued');
  assert.equal(t.DB.db.prepare('SELECT history_id FROM auth').get().history_id, '101');
});

test('a single inbox change with 16 new messages is read completely', async () => {
  const added = Array.from({ length: 16 }, (_, i) => ({ message: { id: 'x' + i } }));
  const messages = Object.fromEntries(added.map(({ message }) => [message.id, meta('News <news@list.com>')]));
  messages.x15 = meta(BOUNCE, [{ name: 'X-Failed-Recipients', value: 'chad@co.com' }]);
  const t = tickSetup({ history: { historyId: '101', history: [{ id: '101', messagesAdded: added }] }, messages });
  t.DB.db.prepare("UPDATE auth SET history_id='100'").run();
  const chad = t.contact(t.job(), { email: 'chad@co.com', status: 'Sent' });
  await t.tick();
  assert.equal(t.statusOf(chad), 'Bounced');
});

test('a busy background run stays under the 50 database queries the free plan allows', async () => {
  const added = Array.from({ length: 15 }, (_, i) => ({ message: { id: 'x' + i } }));
  const messages = Object.fromEntries(added.map(({ message }) => [message.id, meta('News <news@list.com>')]));
  const t = tickSetup({ history: { historyId: '115', history: added.map((m, i) => ({ id: String(101 + i), messagesAdded: [m] })) }, messages });
  t.DB.db.prepare("UPDATE auth SET history_id='100'").run();
  const j = t.job();
  for (let i = 0; i < 30; i++) t.contact(j, { email: 'p' + i + '@d' + (i % 6) + '.com', email_origin: 'pattern', status: 'Queued' });
  t.DB.hooks.queries = 0;
  await t.tick();
  assert.equal(t.sent.length, 1);
  assert.ok(t.DB.hooks.queries < 50, t.DB.hooks.queries + ' queries');
});

// ---------- daily review: Claude reads a report and posts suggestions; nothing applies without a click ----------
test('the review report shows bounces per company and replies per email type', async () => {
  const t = setup();
  const j = t.job();
  t.contact(j, { email: 'a@co.com', status: 'Bounced', email_origin: 'pattern', sent_at: new Date().toISOString() });
  t.contact(j, { email: 'b@co.com', status: 'Replied', kind: 'engineer', sent_at: new Date().toISOString() });
  t.contact(j, { email: 'c@co.com', status: 'Sent', sent_at: new Date().toISOString() });
  const r = await worker.fetch(new Request('https://app/api/agent/report', { headers: { authorization: 'Bearer agent' } }), t.env).then(x => x.json());
  const co = r.domains.find(d => d.domain === 'co.com');
  assert.deepEqual([co.sent, co.bounced, co.replied], [3, 1, 1]);
  assert.deepEqual(r.by_kind.find(k => k.kind === 'engineer'), { kind: 'engineer', sent: 1, replied: 1 });
  assert.equal(r.jobs[0].bounced, 1);
});

test('the review report flags a ready job where nobody has an address and there is no format', async () => {
  const t = setup();
  const j = t.job();
  t.contact(j, { email: '', email_origin: '' });
  const get = () => worker.fetch(new Request('https://app/api/agent/report', { headers: { authorization: 'Bearer agent' } }), t.env).then(x => x.json());
  assert.equal((await get()).jobs.find(x => x.id === j).no_sendable, true);
  t.DB.db.prepare("INSERT INTO patterns(domain,pattern,evidence,matched,sample) VALUES('co.com','{first}.{last}','team page',8,10)").run();
  assert.equal((await get()).jobs.find(x => x.id === j).no_sendable, false);
});

test('the review report covers the rest of the app: people, leads, opportunities, posts, unmarked replies, stuck research, profile gaps', async () => {
  const t = setup(), now = new Date().toISOString(), old = '2026-01-01T00:00:00Z';
  const j = t.job();
  t.DB.db.prepare("UPDATE jobs SET company='Acme' WHERE id=?").run(j);
  t.DB.db.prepare("INSERT INTO jobs(title,company,status,research_at) VALUES('SWE','Stuck Co','researching',?)").run(old);
  t.contact(j, { email: 'r@acme.com', status: 'Replied', sent_at: now });
  t.contact(j, { email: 's@acme.com', status: 'Replied', reply_type: 'positive', sent_at: now });
  const person = (name, company, status) => t.DB.db.prepare(`INSERT INTO people(name,role,company,kind,linkedin_url,reason,note,action,status,created_at,updated_at)
    VALUES(?,'CTO',?,'founder',?,'r','hi','connect_note',?,?,?)`).run(name, company, 'https://www.linkedin.com/in/' + name, status, now, now);
  person('a', 'Acme', 'sent'); person('b', 'Beta', 'accepted'); person('c', 'Beta', 'new'); person('d', 'Gamma', 'skipped');
  const lead = (domain, status, fit) => t.DB.db.prepare('INSERT INTO leads(domain,company,why,source_url,fit,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(domain, domain, 'w', 'u', fit, status, now, now);
  lead('l1.com', 'open', 70); lead('l2.com', 'job', 80); lead('l3.com', 'open', 40);
  t.DB.db.prepare("INSERT INTO opportunities(company,status,state,fit) VALUES('Hatz','signal','new',60),('Dojo','active','dismissed',80),('Low','signal','new',50)").run();
  t.DB.db.prepare("INSERT INTO posts(week,idea,status,created_at) VALUES('2026-12-06','i','draft',?),('2026-12-06','j','posted',?)").run(now, now);
  const r = await worker.fetch(new Request('https://app/api/agent/report', { headers: { authorization: 'Bearer agent' } }), t.env).then(x => x.json());
  const a = r.app;
  assert.deepEqual(a.people, { total: 4, new: 1, sent: 1, accepted: 1, skipped: 1, added_7d: 4 });
  assert.deepEqual(a.people_companies_without_job, ['Beta', 'Gamma']);
  assert.deepEqual(a.leads_7d, { found: 3, became_jobs: 1, open_fit_60: 1 });
  assert.deepEqual(a.opportunities, { total: 3, with_job: 0, fit_60_without_job: 1, dismissed: 1 });
  assert.deepEqual(a.posts_28d, { draft: 1, posted: 1, skipped: 0 });
  assert.equal(a.replies_unmarked, 1);
  assert.deepEqual(a.research_stuck.map(s => s.company), ['Stuck Co']);
  assert.deepEqual(a.profile_missing, ['location', 'work_auth', 'resume']);
});

test('the review report stays under the 50 database queries the free plan allows', async () => {
  const t = setup();
  const j = t.job();
  for (let d = 0; d < 10; d++) {
    t.DB.db.prepare('INSERT INTO patterns(domain,pattern,approved_at) VALUES(?,?,?)').run('d' + d + '.com', '{first}', new Date().toISOString());
    t.contact(j, { email: 'a@d' + d + '.com', status: 'Sent', email_origin: 'pattern', sent_at: new Date().toISOString() });
  }
  t.DB.hooks.queries = 0;
  const r = await worker.fetch(new Request('https://app/api/agent/report', { headers: { authorization: 'Bearer agent' } }), t.env);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).domains.length, 10);
  assert.ok(t.DB.hooks.queries < 50, t.DB.hooks.queries + ' queries');
});

test('review suggestions replace the previous ones, and an action runs only when Akshay clicks Apply', async () => {
  const t = setup();
  const j = t.job();
  const q1 = t.contact(j, { status: 'Queued' });
  const agentPost = body => t.post('/api/agent/suggestions', body, { authorization: 'Bearer agent' });
  await agentPost({ suggestions: [{ title: 'old', detail: 'x' }] });
  assert.equal((await agentPost({ suggestions: [{ title: 'Bad action', detail: 'x', action: { type: 'send_everything' } }] })).status, 400);
  await agentPost({ suggestions: [{ title: 'Stop Co queue', detail: '2 of 3 bounced', action: { type: 'stop_queue', job_id: j } }, { title: 'Shorter emails', detail: 'replies...' }] });
  const list = await worker.fetch(new Request('https://app/api/suggestions', { headers: { cookie: t.cookie } }), t.env).then(x => x.json());
  assert.deepEqual(list.map(s => s.title), ['Stop Co queue', 'Shorter emails']);
  assert.equal(t.row(q1).status, 'Queued'); // nothing applied yet
  assert.equal((await t.post(`/api/suggestions/${list[0].id}/apply`)).status, 200);
  assert.equal(t.row(q1).status, 'New');
  await t.post(`/api/suggestions/${list[1].id}/dismiss`);
  assert.equal((await worker.fetch(new Request('https://app/api/suggestions', { headers: { cookie: t.cookie } }), t.env).then(x => x.json())).length, 0);
});

test('Review now, and the daily 8:00 schedule, start the research routine with "review"', async () => {
  const t = setup();
  Object.assign(t.env, { ROUTINE_FIRE_URL: 'https://api.anthropic.com/v1/claude_code/routines/trig_x/fire', ROUTINE_TOKEN: 'tok' });
  const fired = [];
  globalThis.fetch = async (url, init) => { fired.push(JSON.parse(init.body).text); return new Response(JSON.stringify({ claude_code_session_url: 'https://claude.ai/s/r' }), { status: 200 }); };
  assert.equal((await t.post('/api/review')).status, 200);
  await worker.scheduled({ cron: '0 15 * * *' }, t.env, { waitUntil() {} });
  assert.deepEqual(fired, ['review', 'review']);
  assert.equal(t.DB.db.prepare('SELECT review_url FROM auth').get().review_url, 'https://claude.ai/s/r');
});

test('the jobs list shows what a research run is doing', async () => {
  const t = setup();
  Object.assign(t.env, { ROUTINE_FIRE_URL: 'https://api.anthropic.com/v1/claude_code/routines/trig_x/fire', ROUTINE_TOKEN: 'tok' });
  const j = t.job();
  globalThis.fetch = async () => new Response(JSON.stringify({ claude_code_session_url: 'https://claude.ai/s/1' }), { status: 200 });
  await t.post(`/api/jobs/${j}/retry`);
  const get = (path, headers = { cookie: t.cookie }) => worker.fetch(new Request('https://app' + path, { headers }), t.env).then(r => r.json());
  const row = async () => (await get('/api/jobs')).find(x => x.id === j);
  let r = await row();
  assert.equal(r.progress, 'Waiting for the research run to start');
  assert.ok(r.research_at && r.progress_at);
  await get(`/api/agent/jobs/${j}`, { authorization: 'Bearer agent' });
  assert.equal((await row()).progress, 'Reading the job and your resume');
  const p = await t.post(`/api/agent/jobs/${j}/progress`, { step: 'Finding people: 12 of 30' }, { authorization: 'Bearer agent' });
  assert.equal(p.status, 200);
  assert.equal((await row()).progress, 'Finding people: 12 of 30');
});

// ---------- startup leads ----------
const lead = (domain, fit, verified = true) => ({ company: domain.split('.')[0], domain, why: 'Raised $8M seed on Nov 28', source_url: 'https://techcrunch.com/x',
  location: 'US remote OK', fit, fit_notes: 'Strong: Python, agents. Gap: Go.',
  roles: [{ title: 'AI Engineer', url: `https://jobs.ashbyhq.com/${domain}/1`, verified, years: '1-3', posted_at: new Date(Date.now() - 3600000).toISOString() }] });

test('the morning leads run saves leads and turns the top 5 strong ones (fit 60+) into jobs, without spending Hunter credits', async () => {
  const t = hunterSetup();
  Object.assign(t.env, { ROUTINE_FIRE_URL: 'https://api.anthropic.com/v1/claude_code/routines/trig_x/fire', ROUTINE_TOKEN: 'tok' });
  const fired = [];
  const hunterFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).includes('/routines/') ? (fired.push(JSON.parse(init.body).text), new Response(JSON.stringify({ claude_code_session_url: 'https://claude.ai/s/l' }))) : hunterFetch(url, init);
  await t.post('/api/hunter', { key: 'k' });
  await worker.scheduled({ cron: '0 10 * * *', scheduledTime: Date.parse('2026-12-07T10:00:00Z') }, t.env, { waitUntil() {} }); // a Monday
  assert.deepEqual(fired, ['leads', 'people']);
  const prof = await t.agent('/api/agent/profile');
  assert.equal(prof.status, 200);
  assert.ok('resume_b64' in prof.body && !JSON.stringify(prof.body).includes('"k"'));
  const body = { leads: [lead('a.com', 90), lead('b.com', 85), lead('c.com', 80), lead('d.com', 75), lead('e.com', 95, false), lead('f.com', 60), lead('g.com', 55)] };
  const r = await t.post('/api/agent/leads', body, { authorization: 'Bearer agent' });
  assert.equal(r.status, 200);
  const jobs = t.DB.db.prepare('SELECT company, domain, hunter, url FROM jobs ORDER BY id').all();
  assert.deepEqual(jobs.map(j => j.domain), ['a.com', 'b.com', 'c.com', 'd.com', 'f.com']); // verified role, fit 60+, best first, 5 a day
  assert.ok(jobs.every(j => j.hunter === 'later'));
  assert.equal(fired.length, 7);
  // Posting again the same day makes no more jobs.
  await t.post('/api/agent/leads', body, { authorization: 'Bearer agent' });
  assert.equal(t.DB.db.prepare('SELECT COUNT(*) n FROM jobs').get().n, 5);
  // Research for those jobs is told to wait for the click.
  const h = await t.agent('/api/agent/hunter?domain=a.com');
  assert.match(h.body.skipped, /click/);
  assert.equal(t.hits.search.length, 0);
  // The list shows open leads, best fit first.
  const list = (await t.get('/api/leads')).body;
  assert.deepEqual(list.map(l => l.domain), ['e.com', 'a.com', 'b.com', 'c.com', 'd.com', 'f.com', 'g.com']);
  assert.equal(list[1].roles[0].title, 'AI Engineer');
  assert.ok(list[1].job_id);
});

test('Get email format spends one Hunter search and fills in the real addresses it found', async () => {
  const t = hunterSetup();
  await t.post('/api/hunter', { key: 'k' });
  t.DB.db.prepare("INSERT INTO jobs(title,company,domain,hunter,status) VALUES('AI Engineer','Co','co.com','later','ready')").run();
  const j = t.DB.db.prepare('SELECT max(id) id FROM jobs').get().id;
  const ann = t.contact(j, { name: 'Ann Lee', email: '', email_origin: '' });
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).includes('domain-search') ? (t.hits.search.push(String(url)), new Response(JSON.stringify({ data: { pattern: '{first}.{last}',
    emails: [{ value: 'ann.lee@co.com', first_name: 'Ann', last_name: 'Lee' }] } }))) : orig(url, init);
  const r = await t.post(`/api/jobs/${j}/hunter`);
  assert.equal(r.status, 200);
  assert.equal(t.hits.search.length, 1);
  assert.deepEqual({ ...t.DB.db.prepare('SELECT email, email_origin FROM contacts WHERE id=?').get(ann) }, { email: 'ann.lee@co.com', email_origin: 'found' });
  assert.equal(t.DB.db.prepare("SELECT pattern FROM patterns WHERE domain='co.com'").get().pattern, '{first}.{last}');
  assert.equal(t.DB.db.prepare('SELECT hunter FROM jobs WHERE id=?').get(j).hunter, '');
});

test('Get email format saves no format when Hunter showed no real named address that fits it', async () => {
  const t = hunterSetup();
  await t.post('/api/hunter', { key: 'k' });
  t.DB.db.prepare("INSERT INTO jobs(title,company,domain,hunter,status) VALUES('AI Engineer','Co','co.com','later','ready')").run();
  const j = t.DB.db.prepare('SELECT max(id) id FROM jobs').get().id;
  const orig = globalThis.fetch;
  const answer = emails => { globalThis.fetch = async (url, init) => String(url).includes('domain-search') ? new Response(JSON.stringify({ data: { pattern: '{first}.{last}', emails } })) : orig(url, init); };
  answer([]);
  assert.equal((await t.post(`/api/jobs/${j}/hunter`)).status, 200);
  assert.equal(t.DB.db.prepare('SELECT COUNT(*) n FROM patterns').get().n, 0);
  answer([{ value: 'alee@co.com', first_name: 'Ann', last_name: 'Lee' }, { value: 'bob@co.com', first_name: 'Bob', last_name: 'Ray' }]);
  assert.equal((await t.post(`/api/jobs/${j}/hunter`)).status, 200);
  assert.equal(t.DB.db.prepare('SELECT COUNT(*) n FROM patterns').get().n, 0);
});

test('leads can be dismissed or made into a job by hand; research saves a fit score', async () => {
  const t = hunterSetup();
  Object.assign(t.env, { ROUTINE_FIRE_URL: 'https://api.anthropic.com/v1/claude_code/routines/trig_x/fire', ROUTINE_TOKEN: 'tok' });
  globalThis.fetch = async () => new Response(JSON.stringify({ claude_code_session_url: 'https://claude.ai/s/l' }));
  await t.post('/api/agent/leads', { leads: [lead('x.com', 50), lead('y.com', 40)] }, { authorization: 'Bearer agent' });
  const [x, y] = (await t.get('/api/leads')).body;
  await t.post(`/api/leads/${y.id}/dismiss`);
  const made = await t.post(`/api/leads/${x.id}/job`);
  assert.equal(made.status, 201);
  const { id } = await made.json();
  assert.deepEqual((await t.get('/api/leads')).body.map(l => [l.domain, l.job_id]), [['x.com', id]]);
  const T = ['recruiter_subject', 'recruiter_body', 'engineer_subject', 'engineer_body', 'recruiter_followup', 'engineer_followup', 'value_followup', 'recruiter_linkedin', 'engineer_linkedin'];
  await t.post(`/api/agent/jobs/${id}/results`, { domain: 'x.com', size_mode: 'startup', pattern: null, fit: 82, fit_notes: 'Good match',
    templates: Object.fromEntries(T.map(f => [f, 'x'])), contacts: [] }, { authorization: 'Bearer agent' });
  assert.deepEqual({ ...t.DB.db.prepare('SELECT fit, fit_notes FROM jobs WHERE id=?').get(id) }, { fit: 82, fit_notes: 'Good match' });
});

test('only roles first posted in the last 7 days count, and a role seen on an earlier day is a repost', async () => {
  const t = hunterSetup();
  Object.assign(t.env, { ROUTINE_FIRE_URL: 'https://api.anthropic.com/v1/claude_code/routines/trig_x/fire', ROUTINE_TOKEN: 'tok' });
  globalThis.fetch = async () => new Response(JSON.stringify({ claude_code_session_url: 'https://claude.ai/s/l' }));
  const h = n => new Date(Date.now() - n * 3600000).toISOString();
  const withRole = (domain, fit, posted_at, extra = {}) => ({ ...lead(domain, fit), roles: [{ title: 'AI Engineer', url: `https://jobs.ashbyhq.com/${domain}/1`, verified: true, years: '1-3', posted_at, ...extra }] });
  // A role the app already saw 9 days ago comes back with a fresh date: a repost.
  t.DB.db.prepare("INSERT INTO leads(domain,company,why,fit,roles,status,created_at,updated_at) VALUES('old.com','old','x',90,?,'dismissed',?,?)")
    .run(JSON.stringify([{ title: 'AI Engineer', url: 'https://jobs.ashbyhq.com/old.com/1', verified: true, posted_at: h(216), first_seen: h(216) }]), h(216), h(216));
  await t.post('/api/agent/leads', { leads: [withRole('new.com', 75, h(20)), withRole('mid.com', 95, h(100)), withRole('stale.com', 95, h(200)), withRole('nodate.com', 95, ''),
    withRole('flag.com', 95, h(5), { repost: true }), withRole('old.com', 95, h(3))] }, { authorization: 'Bearer agent' });
  assert.deepEqual(t.DB.db.prepare('SELECT domain FROM jobs').all().map(j => j.domain), ['mid.com', 'new.com']);
  const list = (await t.get('/api/leads')).body;
  assert.deepEqual(list.map(l => l.domain), ['mid.com', 'new.com']);
  assert.ok(list[0].roles[0].posted_at);
});

test('the same company under a second domain updates its existing lead instead of adding a duplicate', async () => {
  const t = hunterSetup();
  await t.post('/api/agent/leads', { leads: [{ ...lead('fieldguide.io', 60), company: 'Fieldguide' }] }, { authorization: 'Bearer agent' });
  await t.post('/api/agent/leads', { leads: [{ ...lead('fieldguide.com', 65), company: 'FieldGuide' }] }, { authorization: 'Bearer agent' });
  assert.deepEqual(t.DB.db.prepare('SELECT domain, fit FROM leads').all().map(r => [r.domain, r.fit]), [['fieldguide.io', 65]]);
});

test('a person added by hand joins the job: typed email kept, otherwise built from the accepted format', async () => {
  const t = hunterSetup();
  t.DB.db.prepare("INSERT INTO jobs(title,company,domain,status) VALUES('AI Engineer','Co','co.com','ready')").run();
  const j = t.DB.db.prepare('SELECT max(id) id FROM jobs').get().id;
  const add = b => t.post(`/api/jobs/${j}/contacts`, b);
  assert.equal((await add({ name: 'Ann Lee', kind: 'engineer', role: 'ML Engineer', email: 'Ann@Co.com' })).status, 201);
  assert.equal((await add({ name: '', kind: 'engineer' })).status, 400);
  assert.equal((await add({ name: 'Bo Diaz', kind: 'boss' })).status, 400);
  assert.equal((await add({ name: 'Bo Diaz', kind: 'recruiter', email: 'nope' })).status, 400);
  assert.equal((await add({ name: 'ann lee', kind: 'engineer' })).status, 409);
  // No email and the format not accepted yet: shows the preview; accepting it fills the address.
  t.DB.db.prepare("INSERT INTO patterns(domain,pattern,evidence) VALUES('co.com','{first}.{last}','LeadIQ')").run();
  assert.equal((await add({ name: 'Bo Diaz', kind: 'recruiter' })).status, 201);
  assert.equal((await t.get(`/api/jobs/${j}`)).body.contacts.find(c => c.name === 'Bo Diaz').preview, 'bo.diaz@co.com');
  // Added after the format is accepted: the address is filled right away (and for anyone else unsent).
  t.DB.db.prepare("UPDATE patterns SET approved_at='2026-12-01' WHERE domain='co.com'").run();
  assert.equal((await add({ name: 'Cy Park', kind: 'engineer' })).status, 201);
  const rows = t.DB.db.prepare('SELECT name, kind, role, employer, email, email_origin, status FROM contacts WHERE job_id=? ORDER BY id').all(j).map(r => ({ ...r }));
  assert.deepEqual(rows, [
    { name: 'Ann Lee', kind: 'engineer', role: 'ML Engineer', employer: 'Co', email: 'ann@co.com', email_origin: 'manual', status: 'New' },
    { name: 'Bo Diaz', kind: 'recruiter', role: '', employer: 'Co', email: 'bo.diaz@co.com', email_origin: 'pattern', status: 'New' },
    { name: 'Cy Park', kind: 'engineer', role: '', employer: 'Co', email: 'cy.park@co.com', email_origin: 'pattern', status: 'New' },
  ]);
  assert.equal((await t.post(`/api/jobs/${j}/contacts`, { name: 'Dee', kind: 'engineer' }, {})).status, 401);
});

test('each person on a job gets a LinkedIn note and profile link; marking sent then accepted counts in Stats', async () => {
  const t = hunterSetup();
  const j = t.job();
  t.DB.db.prepare("UPDATE jobs SET recruiter_linkedin='Hi {first_name}, saw the AI Engineer opening at Co.', engineer_linkedin='Hey {first_name}, engineer note.' WHERE id=?").run(j);
  const a = t.contact(j, { kind: 'recruiter', name: 'Ann Lee', source: 'https://www.linkedin.com/in/annlee' });
  t.contact(j, { kind: 'engineer', name: 'Bo Diaz', employer: 'Co', source: 'https://co.com/team' });
  const people = (await t.get(`/api/jobs/${j}`)).body.contacts;
  const ann = people.find(c => c.name === 'Ann Lee'), bo = people.find(c => c.name === 'Bo Diaz');
  assert.equal(ann.linkedin_note, 'Hi Ann, saw the AI Engineer opening at Co.');
  assert.equal(ann.linkedin_url, 'https://www.linkedin.com/in/annlee');
  assert.equal(bo.linkedin_note, 'Hey Bo, engineer note.');
  assert.equal(bo.linkedin_url, 'https://www.linkedin.com/search/results/people/?keywords=Bo%20Diaz%20Co');
  assert.equal((await t.post(`/api/contacts/${a}/linkedin`, { status: 'maybe' })).status, 400);
  assert.equal((await t.post(`/api/contacts/${a}/linkedin`, { status: 'sent' })).status, 200);
  let s = (await t.get('/api/stats')).body.totals;
  assert.deepEqual([s.linkedin_sent, s.linkedin_accepted], [1, 0]);
  assert.equal((await t.post(`/api/contacts/${a}/linkedin`, { status: 'accepted' })).status, 200);
  s = (await t.get('/api/stats')).body.totals;
  assert.deepEqual([s.linkedin_sent, s.linkedin_accepted], [1, 1]);
  assert.equal((await t.post(`/api/contacts/${a}/linkedin`, { status: '' })).status, 200); // undo
  assert.equal((await t.get(`/api/jobs/${j}`)).body.contacts.find(c => c.id === a).linkedin, '');
  assert.equal((await t.post(`/api/contacts/${a}/linkedin`, { status: 'sent' }, {})).status, 401);
});

test('before the format is accepted, the job page shows the address each person would get', async () => {
  const t = hunterSetup();
  t.DB.db.prepare("INSERT INTO jobs(title,company,domain,status) VALUES('AI Engineer','Co','co.com','ready')").run();
  const j = t.DB.db.prepare('SELECT max(id) id FROM jobs').get().id;
  t.DB.db.prepare("INSERT INTO patterns(domain,pattern,evidence) VALUES('co.com','{first}.{last}','LeadIQ')").run();
  t.contact(j, { name: 'Ann Lee', email: '', email_origin: '' });
  const c = (await t.get(`/api/jobs/${j}`)).body.contacts[0];
  assert.equal(c.email, '');
  assert.equal(c.preview, 'ann.lee@co.com');
});

test('the jobs list shows where each job is: format, ready, sending, emailed, replied', async () => {
  const t = hunterSetup();
  const job = (domain, status = 'ready') => (t.DB.db.prepare("INSERT INTO jobs(title,company,domain,status) VALUES('SWE','Co',?,?)").run(domain, status), t.DB.db.prepare('SELECT max(id) id FROM jobs').get().id);
  const research = job('r.com', 'researching'), failed = job('x.com', 'failed'), none = job('n.com');
  const fmt = job('f.com'); t.contact(fmt, { email: '', email_origin: '' });
  t.DB.db.prepare("INSERT INTO patterns(domain,pattern,evidence,matched,sample) VALUES('f.com','{first}.{last}','team page',8,10)").run();
  const noaddr = job('z.com'); t.contact(noaddr, { email: '', email_origin: '' });
  const ready = job('a.com'); t.contact(ready, { email: 'a@a.com' });
  const sending = job('s.com'); t.contact(sending, { email: 'a@s.com', status: 'Queued' }); t.contact(sending, { email: 'b@s.com', status: 'Sent' });
  const emailed = job('e.com'); t.contact(emailed, { email: 'a@e.com', status: 'Sent' });
  const replied = job('p.com'); t.contact(replied, { email: 'a@p.com', status: 'Replied' });
  const get = (path, headers = { cookie: t.cookie }) => worker.fetch(new Request('https://app' + path, { headers }), t.env).then(r => r.json());
  const stage = Object.fromEntries((await get('/api/jobs')).map(j => [j.id, j.stage]));
  assert.deepEqual([research, failed, none, fmt, noaddr, ready, sending, emailed, replied].map(id => stage[id]),
    ['Researching', 'Research failed', 'No people found', 'Approve format', 'No sendable addresses', 'Ready to send', 'Sending', 'Emailed', 'Replied']);
});

test('stats count sends, bounces and replies by day, address source, kind and company', async () => {
  const t = setup();
  const own = t.job();
  const lead = Number(t.DB.db.prepare("INSERT INTO jobs(title,company,domain,status,lead_id) VALUES('T','Lead Co','lead.com','ready',1)").run().lastInsertRowid);
  const day = '2026-12-01T10:00:00.000Z';
  t.contact(own, { email: 'a@co.com', email_origin: 'found', status: 'Sent', sent_at: day, followed_up_at: day });
  t.contact(own, { email: 'b@co.com', email_origin: 'pattern', status: 'Bounced', sent_at: day });
  t.contact(lead, { kind: 'engineer', email: 'c@lead.com', email_origin: 'pattern', status: 'Replied', sent_at: '2026-12-02T10:00:00.000Z' });
  t.contact(own, { email: 'd@co.com', status: 'Queued' });
  t.contact(own, { email: 'e@co.com', status: 'New' });
  const s = await worker.fetch(new Request("https://app/api/stats", { headers: { cookie: t.cookie } }), t.env).then(r => r.json());
  assert.deepEqual(s.totals, { sent: 3, unique_people: 3, good_outcomes: 0, per_100: 0, bounced: 1, replied: 1, followed_up: 1, queued: 1, linkedin_sent: 0, linkedin_accepted: 0 });
  assert.deepEqual(s.daily.map(d => ({ ...d })), [{ day: '2026-12-01', sent: 2, bounced: 1, replied: 0 }, { day: '2026-12-02', sent: 1, bounced: 0, replied: 1 }]);
  assert.deepEqual(s.by_origin.map(r => [r.key, r.sent, r.bounced, r.replied]), [['found', 1, 0, 0], ['pattern', 2, 1, 1]]);
  assert.deepEqual(s.by_kind.map(r => [r.key, r.sent]), [['engineer', 1], ['recruiter', 2]]);
  assert.deepEqual(s.by_source.map(r => [r.key, r.sent, r.replied]), [['Leads', 1, 1], ['Your jobs', 2, 0]]);
  assert.deepEqual(s.companies.map(r => [r.company, r.job_id, r.sent, r.bounced]), [['Co', own, 2, 1], ['Lead Co', lead, 1, 0]]);
});

test('the review stops a risky queue by itself, and posts a summary and this week\'s fixes PR', async () => {
  const t = setup();
  const j = t.job();
  const q1 = t.contact(j, { status: 'Queued' });
  const agentPost = body => t.post('/api/agent/suggestions', body, { authorization: 'Bearer agent' });
  assert.equal((await agentPost({ suggestions: [{ title: 'Re-run', detail: 'x', auto: true, action: { type: 'rerun_research', job_id: j } }] })).status, 400); // only stopping is automatic
  assert.equal((await agentPost({ summary: 'Yesterday: 40 sent, 9 bounced. I stopped Co.', pr_url: 'https://github.com/akv-iu/outreach-lite/pull/7',
    suggestions: [{ title: 'Stopped the Co queue', detail: '9 of 40 bounced', auto: true, action: { type: 'stop_queue', job_id: j } }, { title: 'Fix the format', detail: 'y' }] })).status, 200);
  assert.equal(t.row(q1).status, 'New');
  const get = p => worker.fetch(new Request('https://app' + p, { headers: { cookie: t.cookie } }), t.env).then(x => x.json());
  assert.deepEqual((await get('/api/suggestions')).map(s => [s.title, s.status]), [['Stopped the Co queue', 'done'], ['Fix the format', 'open']]);
  const r = await get('/api/review');
  assert.equal(r.review_summary, 'Yesterday: 40 sent, 9 bounced. I stopped Co.');
  assert.equal(r.fixes_pr_url, 'https://github.com/akv-iu/outreach-lite/pull/7');
  assert.equal((await agentPost({ pr_url: 'https://evil.example/x', suggestions: [] })).status, 400);
});

test('every Sunday the routine starts with "weekly" to make the week\'s fixes', async () => {
  const t = setup();
  Object.assign(t.env, { ROUTINE_FIRE_URL: 'https://api.anthropic.com/v1/claude_code/routines/trig_x/fire', ROUTINE_TOKEN: 'tok' });
  const fired = [];
  globalThis.fetch = async (url, init) => { fired.push(JSON.parse(init.body).text); return new Response('{}', { status: 200 }); };
  await worker.scheduled({ cron: '0 18 * * SUN' }, t.env, { waitUntil() {} });
  assert.deepEqual(fired, ['weekly']);
});

test('saving the same company and title again within a week asks first, and force saves it', async () => {
  const t = setup();
  globalThis.fetch = async () => new Response(JSON.stringify({ claude_code_session_url: 'https://claude.ai/s/1' }), { status: 200 });
  const job = { title: 'Software Engineer', company: 'Fieldguide', description: 'x' };
  const first = await t.post('/api/jobs', job);
  assert.equal(first.status, 201);
  const again = await t.post('/api/jobs', { ...job, title: ' software engineer ', company: 'FIELDGUIDE' });
  assert.equal(again.status, 409);
  assert.match((await again.json()).error, /already saved/);
  assert.equal((await t.post('/api/jobs', { ...job, title: 'Data Engineer' })).status, 201);
  assert.equal((await t.post('/api/jobs', { ...job, force: true })).status, 201);
  t.DB.db.prepare("UPDATE jobs SET created_at='2026-01-01 00:00:00'").run();
  assert.equal((await t.post('/api/jobs', job)).status, 201);
});

test('a Google sign-in without the Gmail boxes ticked is saved, and the app says which permission is missing', async () => {
  const t = setup();
  const idToken = 'x.' + btoa(JSON.stringify({ email: OWNER, email_verified: true })) + '.y';
  let scope = 'openid email https://www.googleapis.com/auth/gmail.metadata';
  globalThis.fetch = async () => new Response(JSON.stringify({ id_token: idToken, refresh_token: 'r', access_token: 'a', expires_in: 3600, scope }), { status: 200 });
  const login = () => worker.fetch(new Request('https://app/auth/callback?code=c&state=s1', { headers: { cookie: 'st=s1' } }), t.env);
  assert.equal((await login()).status, 302);
  const me = () => worker.fetch(new Request('https://app/api/me', { headers: { cookie: t.cookie } }), t.env).then(r => r.json());
  assert.deepEqual((await me()).missing, ['send email']);
  scope += ' https://www.googleapis.com/auth/gmail.send';
  await login();
  assert.deepEqual((await me()).missing, []);
});

test('the jobs list says who replied and links the Gmail thread', async () => {
  const t = setup();
  const a = t.job(), b = t.job();
  t.contact(a, { name: 'Pat Lee', email: 'p@co.com', status: 'Replied', sent_at: '2026-12-01T10:00:00.000Z', checked_at: '2026-12-05T10:00:00.000Z', gmail_thread_id: 'th1' });
  t.contact(b, { email: 'q@co.com', status: 'Sent', sent_at: '2026-12-01T10:00:00.000Z' });
  const jobs = await worker.fetch(new Request('https://app/api/jobs', { headers: { cookie: t.cookie } }), t.env).then(r => r.json());
  const byId = Object.fromEntries(jobs.map(j => [j.id, j]));
  assert.deepEqual(byId[a].reply, { name: 'Pat Lee', kind: 'recruiter', thread: 'th1', at: '2026-12-05T10:00:00.000Z' });
  assert.equal(byId[b].reply, null);
});

test('the people run saves new people and skips anyone already known', async () => {
  const t = hunterSetup();
  t.contact(t.job(), { name: 'Jane Doe', employer: 'Co', status: 'Sent' });
  const p = (name, company, slug) => ({ name, role: 'Founder', company, kind: 'founder', linkedin_url: 'https://www.linkedin.com/in/' + slug, reason: 'r', note: 'hi', action: 'connect_note' });
  const body = { people: [p('jane doe', 'co', 'jane-new'), p('Ana Ruiz', 'Acme', 'ana'), { ...p('Ana Ruiz', 'Acme', 'ana'), linkedin_url: 'http://linkedin.com/in/ana/?x=1' }] };
  const r = await t.agentPost('/api/agent/people', body);
  assert.deepEqual(r.body, { saved: 1, skipped: 2 });
  assert.equal(t.DB.db.prepare('SELECT COUNT(*) n FROM people').get().n, 1);
  const known = (await t.agent('/api/agent/people/known')).body.people.map(x => x.name.toLowerCase());
  assert.ok(known.includes('jane doe') && known.includes('ana ruiz'));
  assert.deepEqual((await t.agentPost('/api/agent/people', body)).body, { saved: 0, skipped: 3 });
  assert.equal((await t.agentPost('/api/agent/people', { people: [p('X', 'Y', 'x'), { ...p('Z', 'Y', 'z'), kind: 'ceo' }] })).status, 400);
  assert.equal(t.DB.db.prepare('SELECT COUNT(*) n FROM people').get().n, 1);
});

test("the Sunday posts run replaces this week's drafts but keeps posted ones", async () => {
  const t = hunterSetup();
  const e = idea => ({ idea, draft: 'd', hashtags: ['#a'] });
  assert.equal((await t.agentPost('/api/agent/posts', { posts: [e('one'), e('two')] })).status, 200);
  t.DB.db.prepare("UPDATE posts SET status='posted' WHERE idea='one'").run();
  await t.agentPost('/api/agent/posts', { posts: [e('three'), e('four')] });
  assert.deepEqual(t.DB.db.prepare('SELECT idea FROM posts ORDER BY id').all().map(r => r.idea), ['one', 'three', 'four']);
  assert.deepEqual((await t.agent('/api/agent/posts')).body.posts.map(p => p.idea).sort(), ['four', 'one', 'three']);
  assert.equal((await t.agentPost('/api/agent/posts', { posts: [{ idea: 'x' }] })).status, 400);
});

test('people and posts can be marked sent, accepted, posted or skipped from the dashboard', async () => {
  const t = hunterSetup();
  await t.agentPost('/api/agent/people', { people: [{ name: 'Ana', role: 'CTO', company: 'Acme', kind: 'founder', linkedin_url: 'https://linkedin.com/in/ana', reason: 'r', note: 'hi', action: 'connect_note' }] });
  await t.agentPost('/api/agent/posts', { posts: [{ idea: 'i', draft: 'd' }] });
  const people = (await t.get('/api/people')).body, posts = (await t.get('/api/posts')).body;
  assert.ok(Array.isArray(people) && Array.isArray(posts), 'dashboard routes return plain lists, like /api/leads');
  const person = people[0], post = posts[0];
  assert.equal(person.name, 'Ana'); assert.equal(post.idea, 'i');
  const status = async (path, s, headers) => (await t.post(path, { status: s }, headers)).status;
  assert.equal(await status(`/api/people/${person.id}/status`, 'accepted'), 200);
  assert.equal(await status(`/api/posts/${post.id}/status`, 'posted'), 200);
  assert.equal(t.DB.db.prepare('SELECT status FROM people').get().status, 'accepted');
  assert.equal(t.DB.db.prepare('SELECT status FROM posts').get().status, 'posted');
  assert.equal(await status(`/api/people/${person.id}/status`, 'bogus'), 400);
  assert.equal(await status(`/api/posts/${post.id}/status`, 'bogus'), 400);
  assert.equal(await status(`/api/people/${person.id}/status`, 'sent', {}), 401);
});

test('on Sundays the morning cron also starts the posts run, and one failed start does not stop the others', async () => {
  const t = setup();
  Object.assign(t.env, { ROUTINE_FIRE_URL: 'https://api.anthropic.com/v1/claude_code/routines/trig_x/fire', ROUTINE_TOKEN: 'tok' });
  const fired = [];
  globalThis.fetch = async (url, init) => {
    const text = JSON.parse(init.body).text; fired.push(text);
    return text === 'leads' ? new Response('{}', { status: 500 }) : new Response(JSON.stringify({ claude_code_session_url: 'https://claude.ai/s/x' }));
  };
  await worker.scheduled({ cron: '0 10 * * *', scheduledTime: Date.parse('2026-12-13T10:00:00Z') }, t.env, { waitUntil() {} });
  assert.deepEqual(fired, ['leads', 'people', 'posts']);
});

test('the posts run reads recent work from every GitHub repo through the app', async () => {
  const t = hunterSetup();
  t.DB.db.prepare("INSERT OR REPLACE INTO profile(id, github_url) VALUES(1, 'https://github.com/akv-iu')").run();
  const recent = new Date(Date.now() - 2 * 864e5).toISOString();
  const repo = (name, extra = {}) => ({ name, full_name: 'akv-iu/' + name, description: 'd', language: 'JS', html_url: 'https://github.com/akv-iu/' + name, private: false, fork: false, pushed_at: recent, ...extra });
  const seen = [];
  const route = token => async (url, init = {}) => {
    url = String(url); seen.push({ url, auth: init.headers?.Authorization, ua: init.headers?.['User-Agent'] });
    const ok = v => new Response(typeof v === 'string' ? v : JSON.stringify(v));
    if (url.includes('/repos?')) return ok([repo('task-runner'), repo('forked', { fork: true }), repo('old', { pushed_at: '2025-01-01T00:00:00Z' })]);
    if (url.includes('/task-runner/commits?')) return ok([{ sha: 'abc1234567890', commit: { message: 'Add retries\n\nwhy', author: { date: recent } } }]);
    if (url.endsWith('/task-runner/readme')) return ok('# Task runner');
    return new Response('{}', { status: 404 });
  };
  t.env.GITHUB_TOKEN = 'gh\n';
  globalThis.fetch = route();
  const r = await t.agent('/api/agent/github');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.repos.map(x => x.name), ['task-runner'], 'forks and repos untouched for 14 days are left out');
  assert.deepEqual(r.body.repos[0].commits, [{ sha: 'abc1234', date: recent, message: 'Add retries\n\nwhy' }]);
  assert.equal(r.body.repos[0].readme, '# Task runner');
  assert.ok(seen[0].url.startsWith('https://api.github.com/user/repos?'), 'with a token it lists private repos too');
  assert.ok(seen.every(s => s.auth === 'Bearer gh' && s.ua), 'GitHub needs a User-Agent; the token is trimmed');
  delete t.env.GITHUB_TOKEN; seen.length = 0;
  assert.equal((await t.agent('/api/agent/github')).status, 200);
  assert.ok(seen[0].url.startsWith('https://api.github.com/users/akv-iu/repos?') && !seen[0].auth);
  globalThis.fetch = async () => new Response('{}', { status: 403 });
  assert.equal((await t.agent('/api/agent/github')).status, 502);
  t.DB.db.prepare("UPDATE profile SET github_url=''").run();
  assert.equal((await t.agent('/api/agent/github')).status, 400);
});

test('Find people now and Write posts now start a run, with an optional focus', async () => {
  const t = hunterSetup();
  Object.assign(t.env, { ROUTINE_FIRE_URL: 'https://api.anthropic.com/v1/claude_code/routines/trig_x/fire', ROUTINE_TOKEN: 'tok' });
  const fired = [];
  globalThis.fetch = async (url, init) => { fired.push(JSON.parse(init.body).text); return new Response(JSON.stringify({ claude_code_session_url: 'https://claude.ai/s/x' })); };
  assert.equal((await t.post('/api/people/run', { focus: '  Utah founders ' })).status, 200);
  assert.equal((await t.post('/api/posts/run', {})).status, 200);
  assert.equal((await t.post('/api/posts/run', { topic: 'my IntervalAgent project' })).status, 200);
  assert.deepEqual(fired, ['people now: Utah founders', 'posts now', 'posts now: my IntervalAgent project']);
  assert.equal((await t.post('/api/posts/run', { topic: 'x'.repeat(301) })).status, 400);
  assert.equal((await t.post('/api/people/run', {}, {})).status, 401);
  assert.equal(fired.length, 3);
});

test('on-demand post drafts are added next to the Sunday ones', async () => {
  const t = hunterSetup();
  const e = idea => ({ idea, draft: 'd' });
  await t.agentPost('/api/agent/posts', { posts: [e('sunday')] });
  assert.equal((await t.agentPost('/api/agent/posts', { posts: [e('extra')], add: true })).status, 200);
  assert.deepEqual(t.DB.db.prepare('SELECT idea FROM posts ORDER BY id').all().map(r => r.idea), ['sunday', 'extra']);
});

test('the People page gets everyone, so search and the acceptance numbers cover the whole list', async () => {
  const t = hunterSetup();
  const ins = t.DB.db.prepare("INSERT INTO people(name,role,company,kind,linkedin_url,reason,note,action,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  for (let i = 0; i < 75; i++) ins.run('P' + i, 'r', 'C' + i, 'engineer', 'https://www.linkedin.com/in/p' + i, 'r', 'n', 'connect_note', i % 3 ? 'sent' : 'accepted', 'x', 'x');
  assert.equal((await t.get('/api/people')).body.length, 75);
});

test('leads list newest day first, and within a day the ones not emailed yet come first', async () => {
  const t = hunterSetup();
  const ins = t.DB.db.prepare("INSERT INTO leads(domain,company,why,fit,roles,job_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)");
  const roles = JSON.stringify([{ title: 'AI Engineer', posted_at: new Date().toISOString(), first_seen: new Date().toISOString() }]);
  const now = new Date().toISOString(), yesterday = new Date(Date.now() - 864e5).toISOString();
  const emailed = t.job(); t.contact(emailed, { status: 'Sent' });
  const drafted = t.job(); t.contact(drafted, { status: 'New' });
  ins.run('old.com', 'Old', 'w', 99, roles, null, yesterday, now);
  ins.run('sent.com', 'Sent', 'w', 95, roles, emailed, now, now);
  ins.run('fresh.com', 'Fresh', 'w', 60, roles, null, now, now);
  ins.run('job.com', 'Job', 'w', 70, roles, drafted, now, now);
  const list = (await t.get('/api/leads')).body;
  assert.deepEqual(list.map(l => [l.domain, l.sent]), [['job.com', 0], ['fresh.com', 0], ['sent.com', 1], ['old.com', 0]]);
});

test('deleting a job removes it and its people, and dismisses the lead it came from', async () => {
  const t = hunterSetup();
  const j = t.job(), keep = t.job();
  t.contact(j, { status: 'Sent' }); t.contact(j); t.contact(keep);
  t.DB.db.prepare("INSERT INTO leads(domain,company,why,job_id,created_at,updated_at) VALUES('x.com','X','w',?, 'x','x')").run(j);
  assert.equal((await t.post(`/api/jobs/${j}/delete`, {}, {})).status, 401);
  assert.equal((await t.post(`/api/jobs/${j}/delete`, {})).status, 200);
  assert.equal(t.DB.db.prepare('SELECT COUNT(*) n FROM jobs WHERE id=?').get(j).n, 0);
  assert.equal(t.DB.db.prepare('SELECT COUNT(*) n FROM contacts WHERE job_id=?').get(j).n, 0);
  assert.equal(t.DB.db.prepare('SELECT COUNT(*) n FROM contacts WHERE job_id=?').get(keep).n, 1, 'other jobs keep their people');
  assert.deepEqual({ ...t.DB.db.prepare("SELECT status, job_id FROM leads WHERE domain='x.com'").get() }, { status: 'dismissed', job_id: null });
  assert.equal((await t.post(`/api/jobs/${j}/delete`, {})).status, 404);
});

const quietThread = { messages: [{ payload: { headers: [{ name: 'From', value: OWNER }] } }] };
const due = t => t.get ? t.get('/api/followups') : worker.fetch(new Request('https://app/api/followups', { headers: { cookie: t.cookie } }), t.env).then(r => r.json());

test('three follow-ups go out a week apart: the bump, the add-value note, then the graceful exit', async () => {
  const t = setup({ thread: quietThread });
  const j = t.job();
  t.DB.db.prepare("UPDATE jobs SET value_followup='Hi {first_name}, saw your launch. Sharing one result.' WHERE id=?").run(j);
  const a = t.contact(j, { status: 'Sent', gmail_message_id: 'm', gmail_thread_id: 't1', sent_at: '2026-01-01T00:00:00.000Z', followup_at: '2026-01-08T00:00:00.000Z' });
  const texts = [];
  for (const step of [1, 2, 3]) {
    const [u] = await due(t);
    assert.equal(u.step, step);
    texts.push(u.text);
    assert.equal((await t.post(`/api/contacts/${a}/followup`)).status, 200);
    assert.equal(t.row(a).followup_step, step);
  }
  assert.match(texts[1], /^Hi Jane, saw your launch/);
  assert.match(texts[2], /keep waiting, or move on/);
  assert.equal(t.row(a).followup_at, null, 'nothing after the third');
  assert.equal((await due(t)).length, 0);
  assert.equal((await t.post(`/api/contacts/${a}/followup`)).status, 409);
  assert.equal(t.sends(), 3);
});

test('a job without an add-value note goes from the bump straight to the exit at day 21', async () => {
  const t = setup({ thread: quietThread });
  const a = t.contact(t.job(), { status: 'Sent', gmail_message_id: 'm', gmail_thread_id: 't1', sent_at: '2026-01-01T00:00:00.000Z', followup_at: '2026-01-08T00:00:00.000Z' });
  await t.post(`/api/contacts/${a}/followup`);
  assert.equal(t.row(a).followup_at, '2026-01-22T00:00:00.000Z');
  assert.equal((await due(t))[0].step, 3);
});

test('Stop follow-ups takes a person off the list for good', async () => {
  const t = setup({ thread: quietThread });
  const a = t.contact(t.job(), { status: 'Sent', gmail_message_id: 'm', gmail_thread_id: 't1', sent_at: '2026-01-01T00:00:00.000Z', followup_at: '2026-01-08T00:00:00.000Z' });
  assert.equal((await t.post(`/api/contacts/${a}/stop-followups`)).status, 200);
  assert.equal((await due(t)).length, 0);
  assert.equal((await t.post(`/api/contacts/${a}/followup`)).status, 409);
  assert.equal(t.sends(), 0);
});

// ---------- Phase 1: email evidence and sender protection ----------
const TPL9 = ['recruiter_subject', 'recruiter_body', 'engineer_subject', 'engineer_body', 'recruiter_followup', 'engineer_followup', 'value_followup', 'recruiter_linkedin', 'engineer_linkedin'];

test('the migrations bring the 2026-12-08 live schema up to schema.sql without touching existing rows', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./fixtures/schema-2026-12-08.sql', import.meta.url), 'utf8'));
  db.prepare("INSERT INTO jobs(id,title,company,domain) VALUES(5,'T','Co','co.com')").run();
  db.prepare("INSERT INTO contacts(id,job_id,kind,name,role,employer,source,reason,email,email_origin,status) VALUES(26,5,'recruiter','Jane Doe','R','Co','s','r','jane.doe@co.com','pattern','Sending')").run();
  db.prepare("INSERT INTO patterns(domain,pattern,evidence,approved_at) VALUES('co.com','{first}.{last}','Hunter','2026-12-01T00:00:00Z')").run();
  for (const f of readdirSync(new URL('../migrations/', import.meta.url)).sort()) db.exec(readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8'));
  const p = db.prepare('SELECT * FROM patterns').get(), c = db.prepare('SELECT * FROM contacts').get();
  assert.deepEqual([p.pattern, p.approved_at, p.matched, p.sample, p.sources, p.check_result, p.flag], ['{first}.{last}', '2026-12-01T00:00:00Z', null, null, '', '', '']);
  assert.deepEqual([c.status, c.email, c.email_source], ['Sending', 'jane.doe@co.com', '']);
  const cols = (d, tb) => d.prepare(`PRAGMA table_info(${tb})`).all().map(r => r.name).sort();
  const fresh = fakeD1().db;
  const tables = d => d.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name);
  assert.deepEqual(tables(db), tables(fresh));
  for (const tb of tables(fresh)) assert.deepEqual(cols(db, tb), cols(fresh, tb), tb); // schema.sql and the migrations agree
});

// Cloudflare's free plan allows 5M rows read a day, counted as rows looked through. The once-a-minute run must not scan all contacts.
test('the once-a-minute queries use an index, on a fresh database and after the migrations', () => {
  const migrated = new DatabaseSync(':memory:');
  migrated.exec(readFileSync(new URL('./fixtures/schema-2026-12-08.sql', import.meta.url), 'utf8'));
  for (const f of readdirSync(new URL('../migrations/', import.meta.url)).sort()) migrated.exec(readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8'));
  const dom = "lower(substr(email, instr(email,'@')+1))";
  const queries = [
    "SELECT id, lower(email) AS email, gmail_thread_id FROM contacts WHERE status='Sent'", // scanInbox
    "SELECT id, email, email_origin FROM contacts WHERE status='Queued' ORDER BY email_origin='pattern', id", // sendNext
    `SELECT ${dom} AS domain, status, email_origin, sent_at FROM contacts WHERE sent_at IS NOT NULL AND ${dom} IN (?,?)`, // domainStates
  ];
  for (const [name, db] of [['fresh', fakeD1().db], ['migrated', migrated]])
    for (const sql of queries) {
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...(sql.includes('IN (?,?)') ? ['a.com', 'b.com'] : [])).map(r => r.detail).join(' | ');
      assert.match(plan, /SEARCH contacts USING INDEX/, `${name}: ${sql}\n${plan}`);
    }
});

function checkSetup({ verify = 'valid', acceptAll = false, key = 'k' } = {}) {
  const t = setup();
  const hits = [];
  if (key) t.DB.db.prepare('INSERT INTO profile(id,hunter_key) VALUES(1,?)').run(key);
  if (acceptAll) t.DB.db.prepare('INSERT INTO hunter_cache(key,body,fetched_at) VALUES(?,?,?)').run('co.com|', JSON.stringify({ data: { accept_all: true, emails: [] } }), new Date().toISOString());
  globalThis.fetch = async url => {
    url = String(url);
    if (url.startsWith('https://api.hunter.io/v2/email-verifier')) { hits.push(new URL(url).searchParams.get('email')); return new Response(JSON.stringify({ data: { status: verify } })); }
    return new Response('{}', { status: 404 });
  };
  const page = async j => worker.fetch(new Request(`https://app/api/jobs/${j}`, { headers: { cookie: t.cookie } }), t.env).then(r => r.json());
  return { ...t, hits, page };
}

test('accepting a format checks one built address with Hunter, once per format', async () => {
  const t = checkSetup();
  const j = t.job();
  const odd = t.contact(j, { name: 'Mary-Jane Watson', email: '' }), ann = t.contact(j, { name: 'Ann Lee', email: '' }), bo = t.contact(j, { name: 'Bo Diaz', email: '' });
  assert.equal((await t.post('/api/patterns', { job_id: j, domain: 'co.com', pattern: '{first}.{last}' })).status, 200);
  assert.deepEqual(t.hits, ['ann.lee@co.com']); // the first name a format maps cleanly, not the hyphenated one
  const p = t.DB.db.prepare('SELECT * FROM patterns').get();
  assert.deepEqual([p.check_email, p.check_result, p.check_pattern, !!p.approved_at], ['ann.lee@co.com', 'valid', '{first}.{last}', true]);
  const labels = Object.fromEntries((await t.page(j)).contacts.map(c => [c.id, c.address]));
  assert.deepEqual([labels[ann], labels[bo], labels[odd]], ['strong', 'strong', 'unsure']);
  await t.post('/api/patterns', { job_id: j, domain: 'co.com', pattern: '{first}.{last}' });
  assert.equal(t.hits.length, 1); // same format again: no second credit
});

test('a format Hunter says is wrong is not accepted, builds nothing, and Approve anyway does not check again', async () => {
  const t = checkSetup({ verify: 'invalid' });
  const j = t.job();
  const ann = t.contact(j, { name: 'Ann Lee', email: '' });
  const r = await t.post('/api/patterns', { job_id: j, domain: 'co.com', pattern: '{first}.{last}' });
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /ann\.lee@co\.com/);
  assert.equal(t.row(ann).email, '');
  assert.equal(t.DB.db.prepare('SELECT approved_at FROM patterns').get().approved_at, null);
  assert.equal((await t.post('/api/patterns', { job_id: j, domain: 'co.com', pattern: '{first}.{last}', force: true })).status, 200);
  assert.equal(t.hits.length, 1);
  assert.equal((await t.page(j)).contacts[0].address, 'weak');
});

test('no Hunter check (and no credit) when the company accepts all mail or there is no Hunter key', async () => {
  for (const opts of [{ acceptAll: true }, { key: '' }]) {
    const t = checkSetup(opts);
    const j = t.job();
    t.contact(j, { name: 'Ann Lee', email: '' });
    assert.equal((await t.post('/api/patterns', { job_id: j, domain: 'co.com', pattern: '{first}.{last}' })).status, 200);
    assert.deepEqual(t.hits, []);
    assert.equal((await t.page(j)).contacts[0].address, opts.acceptAll ? 'unsure' : 'weak');
  }
});

test('weak and unsure addresses are left out of a send unless picked one by one; bounced addresses never go', async () => {
  const t = checkSetup();
  const j = t.job();
  const found = t.contact(j, { email: 'f@co.com', email_origin: 'found' });
  const weak = t.contact(j, { name: 'Ann Lee', email: 'ann.lee@co.com', email_origin: 'pattern' });
  const old = t.contact(t.job(), { name: 'Bo Diaz', email: 'bo.diaz@co.com', email_origin: 'pattern', status: 'Bounced' });
  const again = t.contact(j, { name: 'Bo Diaz', email: 'bo.diaz@co.com', email_origin: 'found' });
  const labels = Object.fromEntries((await t.page(j)).contacts.map(c => [c.id, c.address]));
  assert.deepEqual([labels[found], labels[weak], labels[again]], ['hunter', 'weak', 'bounced']);
  assert.equal((await (await t.post(`/api/jobs/${j}/queue`, { ids: [found, weak, again] })).json()).queued, 1);
  assert.deepEqual([found, weak, again, old].map(id => t.row(id).status), ['Queued', 'New', 'New', 'Bounced']);
  assert.equal((await (await t.post(`/api/jobs/${j}/queue`, { ids: [weak, again], unsure_ok: true })).json()).queued, 1);
  assert.deepEqual([t.row(weak).status, t.row(again).status], ['Queued', 'New']);
});

test('research results keep format counts, and an address published on a public page is marked published', async () => {
  const t = checkSetup();
  const j = t.job();
  const r = await t.post(`/api/agent/jobs/${j}/results`, { domain: 'co.com', size_mode: 'big', templates: Object.fromEntries(TPL9.map(f => [f, 'x'])),
    pattern: { pattern: '{first}.{last}', evidence: 'team page', matched: 6, sample: 7, sources: ['https://co.com/team'], conflicts: '' },
    contacts: [{ kind: 'engineer', name: 'Ann Lee', role: 'EM', employer: 'Co', source: 'https://x.com/ann', reason: 'r', email: 'ann@co.com', email_source: 'https://co.com/blog/ann' }] }, { authorization: 'Bearer agent' });
  assert.equal(r.status, 200);
  const p = t.DB.db.prepare('SELECT * FROM patterns').get();
  assert.deepEqual([p.matched, p.sample, p.sources], [6, 7, 'https://co.com/team']);
  const c = (await t.page(j)).contacts[0];
  assert.deepEqual([c.email_origin, c.email_source, c.address], ['published', 'https://co.com/blog/ann', 'published']);
});

test('a company that bounces twice takes its people out of the queue and needs its format accepted again; Resume restarts nobody', async () => {
  const t = tickSetup();
  const j = t.job();
  t.DB.db.prepare('INSERT INTO patterns(domain,pattern,approved_at) VALUES(?,?,?)').run('co.com', '{first}', t.ago(60));
  [1, 2].forEach(i => t.contact(j, { email: `gone${i}@co.com`, email_origin: 'pattern', status: 'Bounced', sent_at: t.ago(20) }));
  const next = t.contact(j, { email: 'n@co.com', email_origin: 'pattern', status: 'Queued' });
  await t.tick();
  assert.equal(t.statusOf(next), 'New');
  assert.match(t.row(next).send_error, /bounced/i);
  const p = t.DB.db.prepare('SELECT approved_at, flag FROM patterns').get();
  assert.equal(p.approved_at, null);
  assert.match(p.flag, /2 bounces/);
  await t.post('/api/domains/resume', { domain: 'co.com' });
  await t.tick();
  assert.deepEqual([t.statusOf(next), t.sent.length], ['New', 0]);
});

test('a stuck send marked Sent after checking Gmail gets a sent date and its follow-ups; marked New it can go again', async () => {
  const t = setup();
  const j = t.job();
  const a = t.contact(j, { status: 'Sending', email_origin: 'pattern' }), b = t.contact(j, { status: 'Sending', email: 'b@co.com' });
  await t.post('/api/contacts/' + a, { status: 'Sent' });
  const r = t.row(a);
  assert.equal(r.status, 'Sent');
  assert.ok(r.sent_at && Date.parse(r.followup_at) - Date.parse(r.sent_at) === 7 * 864e5);
  await t.post('/api/contacts/' + b, { status: 'New' });
  assert.deepEqual([t.row(b).status, t.row(b).sent_at], ['New', null]);
});

test('a "delivery delayed" notice from the mailer daemon is not counted as a bounce', async () => {
  const t = tickSetup({
    history: { historyId: '101', history: [{ id: '101', messagesAdded: [{ message: { id: 'd1' } }] }] },
    messages: { d1: meta(BOUNCE, [{ name: 'X-Failed-Recipients', value: 'chad@co.com' }, { name: 'Subject', value: 'Delivery Status Notification (Delay)' }]) },
  });
  t.DB.db.prepare("UPDATE auth SET history_id='100'").run();
  const chad = t.contact(t.job(), { email: 'chad@co.com', status: 'Sent', gmail_thread_id: 'tc' });
  await t.tick();
  assert.equal(t.statusOf(chad), 'Sent');
});

// ---------- Phase 2: people evidence, ranking, one identity ----------
const results = (contacts) => ({ domain: 'co.com', size_mode: 'big', templates: Object.fromEntries(TPL9.map(f => [f, 'x'])), pattern: null, contacts });
const person = (name, extra = {}) => ({ kind: 'engineer', name, role: 'EM', employer: 'Co', source: `https://co.com/${name.split(' ')[0]}`, reason: 'r', ...extra });

test('research results save role type, rank and employment evidence; the job page lists people by rank', async () => {
  const t = checkSetup();
  const j = t.job();
  const r = await t.post(`/api/agent/jobs/${j}/results`, results([
    person('Low Rank', { rank: 30 }),
    person('Old Style'),
    person('Top Lead', { role_type: 'program_lead', rank: 90, rank_why: 'Runs the cohort', employment: 'confirmed', evidence_url: 'https://co.com/team', evidence_date: '2026-11-20' }),
  ]), { authorization: 'Bearer agent' });
  assert.equal(r.status, 200);
  const c = (await t.page(j)).contacts;
  assert.deepEqual(c.map(x => x.name), ['Top Lead', 'Low Rank', 'Old Style']);
  assert.deepEqual([c[0].role_type, c[0].rank, c[0].rank_why, c[0].employment, c[0].evidence_url, c[0].evidence_date],
    ['program_lead', 90, 'Runs the cohort', 'confirmed', 'https://co.com/team', '2026-11-20']);
  assert.deepEqual([c[2].role_type, c[2].rank, c[2].employment], ['', null, '']);
});

test('someone already emailed on another job is recognised by LinkedIn profile; a name-only match is only flagged', async () => {
  const t = checkSetup();
  const j1 = t.job(), j2 = t.job();
  t.contact(j1, { name: 'Jane Doe', source: 'https://www.linkedin.com/in/janedoe', email: 'jane@co.com', email_origin: 'found', status: 'Sent' });
  t.contact(j1, { name: 'Sam Lee', employer: 'Co', source: 'https://co.com/team', email: 'sam@co.com', email_origin: 'found', status: 'Sent' });
  const jane = t.contact(j2, { name: 'Jane Doe', source: 'https://linkedin.com/in/JaneDoe/?trk=1', email: 'jane.doe@co.com', email_origin: 'found' });
  const sam = t.contact(j2, { name: 'Sam Lee', employer: 'Co', source: 'https://x.com/sam', email: 's.lee@co.com', email_origin: 'found' });
  const byId = Object.fromEntries((await t.page(j2)).contacts.map(c => [c.id, c]));
  assert.equal(byId[jane].suppressed, 1);
  assert.match(byId[jane].elsewhere, new RegExp(`job ${j1}`));
  assert.equal(byId[sam].suppressed, 0);
  assert.match(byId[sam].maybe_same, new RegExp(`job ${j1}`));
  assert.equal((await (await t.post(`/api/jobs/${j2}/queue`, { ids: [jane, sam] })).json()).queued, 1);
  assert.deepEqual([t.row(jane).status, t.row(sam).status], ['New', 'Queued']);
});

test('Do not contact blocks queueing on every job and in People, keeps the rows, and can be undone', async () => {
  const t = checkSetup();
  const j1 = t.job(), j2 = t.job();
  const a = t.contact(j1, { name: 'Jane Doe', source: 'https://www.linkedin.com/in/janedoe', email: 'jane@co.com', email_origin: 'found' });
  const b = t.contact(j2, { name: 'Jane Doe', source: 'https://www.linkedin.com/in/janedoe/', email: 'jd@other.com', email_origin: 'found' });
  assert.equal((await t.post(`/api/contacts/${a}/dnc`, { reason: 'Asked not to be contacted' })).status, 200);
  for (const [j, id] of [[j1, a], [j2, b]]) {
    assert.equal((await (await t.post(`/api/jobs/${j}/queue`, { ids: [id] })).json()).queued, 0);
    assert.match((await t.page(j)).contacts[0].dnc, /Asked not/);
  }
  const p = await t.post('/api/agent/people', { people: [{ name: 'Jane Doe', role: 'EM', company: 'Co', kind: 'manager', linkedin_url: 'https://linkedin.com/in/JaneDoe',
    reason: 'r', note: 'n', action: 'follow' }] }, { authorization: 'Bearer agent' });
  assert.equal((await p.json()).saved, 0);
  assert.equal(t.DB.db.prepare('SELECT COUNT(*) n FROM contacts').get().n, 2);
  await t.post(`/api/contacts/${a}/dnc`, { undo: true });
  assert.equal((await (await t.post(`/api/jobs/${j2}/queue`, { ids: [b] })).json()).queued, 1);
});

test('the People run skips someone already on a job by LinkedIn profile', async () => {
  const t = checkSetup();
  t.contact(t.job(), { name: 'Jane Doe', source: 'https://www.linkedin.com/in/janedoe' });
  const p = await t.post('/api/agent/people', { people: [{ name: 'Jane D.', role: 'EM', company: 'NewCo', kind: 'manager', linkedin_url: 'https://www.linkedin.com/in/JANEDOE/',
    reason: 'r', note: 'n', action: 'follow' }] }, { authorization: 'Bearer agent' });
  assert.deepEqual(await p.json(), { saved: 0, skipped: 1 });
});

// ---------- Phase 4: personal first line ----------
const HOOK_BODY = "Hi {first_name},\n\nCo's audit agents need clean data. I fixed silent failures in a Node API. Worth a look?\n\nBest regards,\nAkshay";
const mailText = mime => Buffer.from(mime.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString();

test('a contact with a hook gets it as line one; one without gets the template exactly', async () => {
  const t = setup();
  const sent = {}, prev = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/messages/send')) sent[/^To: (.+)$/m.exec(init.body)[1].trim()] = mailText(init.body);
    return prev(url, init);
  };
  const j = t.job();
  t.DB.db.prepare('UPDATE jobs SET recruiter_body=? WHERE id=?').run(HOOK_BODY, j);
  t.contact(j, { status: 'Queued', hook: 'Your QCon talk on evals stuck with me.', hook_url: 'https://qcon.com/t' });
  t.contact(j, { status: 'Queued', name: 'Bo Diaz', email: 'bo@co.com' });
  for (let i = 0; i < 3; i++) await t.tick();
  assert.equal(sent['jane@co.com'], "Hi Jane,\n\nYour QCon talk on evals stuck with me. I fixed silent failures in a Node API. Worth a look?\n\nBest regards,\nAkshay");
  assert.equal(sent['bo@co.com'], HOOK_BODY.replace('{first_name}', 'Bo'));
});

test('research results save the hook and its page', async () => {
  const t = setup();
  const j = t.job();
  const r = await t.post(`/api/agent/jobs/${j}/results`, { domain: 'co.com', size_mode: 'big', pattern: null,
    templates: { ...Object.fromEntries(TPL9.map(f => [f, 'x'])), engineer_body: HOOK_BODY },
    contacts: [{ kind: 'engineer', name: 'Ann Lee', role: 'EM', employer: 'Co', source: 'https://x.com/ann', reason: 'r', rank: 85,
      hook: 'Your QCon talk on evals stuck with me.', hook_url: 'https://qcon.com/t' }] }, { authorization: 'Bearer agent' });
  assert.equal(r.status, 200);
  const c = t.DB.db.prepare('SELECT hook, hook_url FROM contacts WHERE job_id=?').get(j);
  assert.deepEqual({ ...c }, { hook: 'Your QCon talk on evals stuck with me.', hook_url: 'https://qcon.com/t' });
});

test('the hook can be edited by hand, is checked, and can be cleared', async () => {
  const t = setup();
  const j = t.job();
  t.DB.db.prepare('UPDATE jobs SET recruiter_body=? WHERE id=?').run(HOOK_BODY, j);
  const a = t.contact(j);
  assert.equal((await t.post(`/api/contacts/${a}`, { hook: 'Saw your QCon talk.' })).status, 200);
  assert.equal(t.row(a).hook, 'Saw your QCon talk.');
  const bad = await t.post(`/api/contacts/${a}`, { hook: 'Saw your talk — nice.' });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /em dash/);
  assert.equal(t.row(a).hook, 'Saw your QCon talk.');
  assert.equal((await t.post(`/api/contacts/${a}`, { hook: '' })).status, 200);
  assert.equal(t.row(a).hook, '');
});

// ---------- Phase 3: emerging opportunities ----------
const oppFixture = () => JSON.parse(readFileSync(new URL('./fixtures/opportunity-cohort.json', import.meta.url)));
const AGENT = { authorization: 'Bearer agent' };
const getJson = (t, path, headers = { cookie: t.cookie }) => worker.fetch(new Request('https://app' + path, { headers }), t.env).then(r => r.json());
function oppSetup() {
  const t = setup(), fired = [], prev = globalThis.fetch;
  Object.assign(t.env, { ROUTINE_FIRE_URL: 'https://api.anthropic.com/v1/claude_code/routines/trig_x/fire', ROUTINE_TOKEN: 'tok' });
  globalThis.fetch = async (url, init) => String(url).includes('/routines/')
    ? (fired.push(JSON.parse(init.body).text), new Response(JSON.stringify({ claude_code_session_url: 'https://claude.ai/s/o' }))) : prev(url, init);
  const opp = id => t.DB.db.prepare('SELECT * FROM opportunities WHERE id=?').get(id);
  return { ...t, fired, opp };
}

test('Investigate accepts just a note and starts one run for it; an empty request is refused', async () => {
  const t = oppSetup();
  const r = await t.post('/api/opportunities', { note: 'Heard a consultancy runs a Databricks cohort for new grads' });
  assert.equal(r.status, 200);
  const { id } = await r.json();
  assert.deepEqual(t.fired, [`opp_id=${id}`]);
  assert.equal(t.opp(id).request, 'Heard a consultancy runs a Databricks cohort for new grads');
  assert.equal(t.opp(id).run, 'investigating');
  assert.equal((await t.post('/api/opportunities', { note: ' ' })).status, 400);
});

test('investigation findings are saved in their buckets and make one linked job you tick by hand', async () => {
  const t = oppSetup();
  const { id } = await (await t.post('/api/opportunities', { company: 'Northwind', note: 'cohort tip' })).json();
  const r = await t.post(`/api/agent/opportunities/${id}`, oppFixture(), AGENT);
  assert.equal(r.status, 200);
  const { job_id } = await r.json();
  const o = t.opp(id);
  assert.equal(o.status, 'recurring_unknown');
  assert.equal(JSON.parse(o.unknown)[0], 'Next intake date');
  assert.equal(JSON.parse(o.evidence).length, 3);
  assert.equal(o.run, 'done');
  assert.equal(o.job_id, job_id);
  assert.ok(o.recheck_at > new Date(Date.now() + 29 * 864e5).toISOString());
  const job = t.DB.db.prepare('SELECT * FROM jobs WHERE id=?').get(job_id);
  assert.deepEqual([job.title, job.company, job.hunter, job.status], ['Associate Forward Deployed Engineer', 'Northwind Consulting', 'later', 'researching']);
  assert.match(job.description, /Not confirmed: Next intake date/);
  assert.equal((await getJson(t, `/api/jobs/${job_id}`)).job.opportunity_id, id);
  // A second report for the same opportunity reuses the job.
  assert.equal((await (await t.post(`/api/agent/opportunities/${id}`, oppFixture(), AGENT)).json()).job_id, job_id);
});

test('an investigation that finds nothing makes no job', async () => {
  const t = oppSetup();
  const { id } = await (await t.post('/api/opportunities', { company: 'Nobody Inc' })).json();
  const r = await t.post(`/api/agent/opportunities/${id}`, { company: 'Nobody Inc', initiative: 'Rumoured cohort', category: 'program', status: 'insufficient', unknown: ['Whether it exists'] }, AGENT);
  assert.equal((await r.json()).job_id, null);
  assert.equal(t.DB.db.prepare('SELECT COUNT(*) n FROM jobs').get().n, 0);
});

test('discovered opportunities dedupe by initiative, stay two when different, and one email job per company', async () => {
  const t = oppSetup();
  const post = b => t.post('/api/agent/opportunities', b, AGENT);
  assert.equal((await post({ ...oppFixture(), fit: 50 })).status, 200);
  assert.equal((await post({ ...oppFixture(), initiative: 'forward-deployed engineering cohorts' })).status, 200);
  assert.equal((await post({ ...oppFixture(), initiative: 'AI Academy', category: 'program' })).status, 200);
  assert.deepEqual(t.DB.db.prepare('SELECT initiative FROM opportunities ORDER BY id').all().map(r => r.initiative),
    ['Forward Deployed Engineer cohort', 'AI Academy']);
  assert.equal(t.DB.db.prepare('SELECT COUNT(*) n FROM jobs').get().n, 1); // AI Academy (fit 78); the first came in at 50
  assert.equal(t.fired.length, 1);
});

test('a found opportunity with fit 60+ becomes an email job like a lead; below 60 or with nothing known it waits for you', async () => {
  const t = oppSetup();
  const post = b => t.post('/api/agent/opportunities', b, AGENT).then(r => r.json());
  const { id } = await post(oppFixture());
  const o = t.opp(id), job = t.DB.db.prepare('SELECT * FROM jobs WHERE id=?').get(o.job_id);
  assert.deepEqual([job.company, job.domain, job.title, job.hunter, job.status], ['Northwind Consulting', 'northwind.com', 'Associate Forward Deployed Engineer', 'later', 'researching']);
  assert.deepEqual(t.fired, [`job_id=${job.id}`]);
  const low = await post({ ...oppFixture(), company: 'Low Co', domain: 'low.com', fit: 59 });
  const none = await post({ ...oppFixture(), company: 'Thin Co', domain: 'thin.com', status: 'insufficient', evidence: [], next_intake: '' });
  assert.equal(t.opp(low.id).job_id, null);
  assert.equal(t.opp(none.id).job_id, null);
  assert.equal(t.fired.length, 1);
});

test('Email this company: a person or an opportunity starts one job per company, and a second click reuses it', async () => {
  const t = oppSetup();
  const P = { name: 'Ana Ruiz', role: 'CTO', company: 'Acme AI', kind: 'founder', linkedin_url: 'https://www.linkedin.com/in/ana', reason: 'Builds agent infra', signals: 'Raised $5M seed', note: 'hi', action: 'connect_note' };
  await t.post('/api/agent/people', { people: [P, { ...P, name: 'Bo Li', role: 'CEO', linkedin_url: 'https://www.linkedin.com/in/bo' }] }, AGENT);
  const [ana, bo] = t.DB.db.prepare('SELECT id FROM people ORDER BY id').all().map(r => r.id);
  const first = await (await t.post(`/api/people/${ana}/email`, {})).json();
  const job = t.DB.db.prepare('SELECT * FROM jobs WHERE id=?').get(first.job_id);
  assert.equal(job.company, 'Acme AI');
  assert.match(job.description, /Raised \$5M seed/);
  assert.deepEqual(t.fired, [`job_id=${job.id}`]);
  assert.equal((await (await t.post(`/api/people/${bo}/email`, {})).json()).job_id, job.id); // same company: no second research run
  assert.equal(t.fired.length, 1);
  assert.deepEqual((await getJson(t, '/api/people')).map(p => p.job_id), [job.id, job.id]);
  const { id } = await (await t.post('/api/agent/opportunities', { ...oppFixture(), fit: 40 }, AGENT)).json();
  const o = await (await t.post(`/api/opportunities/${id}/email`, {})).json();
  assert.equal(t.opp(id).job_id, o.job_id);
  assert.equal(t.fired.length, 2);
  assert.equal((await t.post('/api/people/999/email', {})).status, 404);
});

test('People keeps at most 2 people per company, counting ones saved on earlier days', async () => {
  const t = oppSetup();
  const p = (name, company) => ({ name, role: 'Engineer', company, kind: 'engineer', linkedin_url: 'https://www.linkedin.com/in/' + name.toLowerCase(), reason: 'r', note: 'hi', action: 'connect_note' });
  assert.deepEqual((await (await t.post('/api/agent/people', { people: [p('A', 'Runlayer'), p('B', 'runlayer'), p('C', 'Runlayer'), p('D', 'Coval')] }, AGENT)).json()), { saved: 3, skipped: 1 });
  assert.deepEqual((await (await t.post('/api/agent/people', { people: [p('E', 'Runlayer '), p('F', 'Coval')] }, AGENT)).json()), { saved: 1, skipped: 1 });
});

test('a recheck cannot move a historical program to active without new evidence', async () => {
  const t = oppSetup();
  const { id } = await (await t.post('/api/opportunities', { company: 'Northwind' })).json();
  await t.post(`/api/agent/opportunities/${id}`, { ...oppFixture(), status: 'historical' }, AGENT);
  const r = await t.post(`/api/agent/opportunities/${id}`, { ...oppFixture(), status: 'active', apply_url: 'https://northwind.com/apply' }, AGENT);
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /new evidence/);
  assert.equal(t.opp(id).status, 'historical');
});

test('a recheck that finds nothing new only updates when it was checked', async () => {
  const t = oppSetup();
  const { id } = await (await t.post('/api/opportunities', { company: 'Northwind' })).json();
  await t.post(`/api/agent/opportunities/${id}`, oppFixture(), AGENT);
  t.DB.db.prepare("UPDATE opportunities SET last_checked='2026-01-01', next_action='mine' WHERE id=?").run(id);
  await t.post(`/api/agent/opportunities/${id}`, { ...oppFixture(), summary: 'reworded', next_action: 'other' }, AGENT);
  const o = t.opp(id);
  assert.equal(o.next_action, 'mine');
  assert.ok(o.last_checked > '2026-01-01');
});

test('due rechecks: at most 3, soonest intake first, never dismissed, applied or not yet due', async () => {
  const t = oppSetup();
  const add = (initiative, extra) => {
    const cols = { company: 'C', domain: 'c.com', initiative, initiative_key: initiative, category: 'program', status: 'upcoming', evidence: '[]', recheck_at: '2026-01-01', state: 'new', ...extra };
    t.DB.db.prepare(`INSERT INTO opportunities(${Object.keys(cols)}) VALUES(${Object.keys(cols).map(() => '?').join(',')})`).run(...Object.values(cols));
  };
  add('late', { next_intake: '2027-09' });
  add('soon', { next_intake: '2027-01' });
  add('none', { state: 'interesting' });
  add('dismissed', { state: 'dismissed', next_intake: '2026-12' });
  add('applied', { state: 'applied', next_intake: '2026-12' });
  add('future', { recheck_at: '2999-01-01', next_intake: '2026-12' });
  add('fourth', { next_intake: '2028-01' });
  const due = await getJson(t, '/api/agent/opportunities/due', AGENT);
  assert.deepEqual(due.map(o => o.initiative), ['soon', 'late', 'fourth']);
});

test('your state on an opportunity can be set, and a bad one is refused', async () => {
  const t = oppSetup();
  const { id } = await (await t.post('/api/opportunities', { company: 'Northwind' })).json();
  assert.equal((await t.post(`/api/opportunities/${id}/state`, { state: 'interesting' })).status, 200);
  assert.equal(t.opp(id).state, 'interesting');
  assert.equal((await t.post(`/api/opportunities/${id}/state`, { state: 'hot' })).status, 400);
  assert.equal((await getJson(t, '/api/opportunities'))[0].state, 'interesting');
});

// ---------- Phase 5: outcomes and learning ----------
test('headline: interviews, meetings, positive replies and referrals per 100 unique people emailed', async () => {
  const t = setup();
  const j1 = t.job(), j2 = t.job();
  const sent = (j, n, extra = {}) => t.contact(j, { name: `P ${n}`, email: `p${n}@co.com`, status: 'Sent', sent_at: '2026-12-01T00:00:00Z', ...extra });
  for (let n = 0; n < 7; n++) sent(j1, n);
  sent(j1, 7, { status: 'Replied', reply_type: 'interview' });
  sent(j1, 8, { status: 'Replied', reply_type: 'positive' });
  sent(j1, 9, { status: 'Replied', reply_type: 'negative' });
  sent(j2, 0); // the same person on a second job counts once
  const s = await getJson(t, '/api/stats');
  assert.equal(s.totals.sent, 11);
  assert.equal(s.totals.unique_people, 10);
  assert.equal(s.totals.good_outcomes, 2);
  assert.equal(s.totals.per_100, 20);
  assert.deepEqual(Object.fromEntries(s.reply_types.map(r => [r.key, r.n])), { interview: 1, negative: 1, positive: 1 });
});

test('a reply type can be set; a bad one is refused; unsubscribe puts the person on do-not-contact', async () => {
  const t = setup();
  const j1 = t.job(), j2 = t.job();
  const a = t.contact(j1, { status: 'Replied' });
  assert.equal((await t.post(`/api/contacts/${a}/reply`, { type: 'meeting' })).status, 200);
  assert.equal(t.row(a).reply_type, 'meeting');
  assert.equal((await t.post(`/api/contacts/${a}/reply`, { type: 'great' })).status, 400);
  assert.equal((await t.post(`/api/contacts/${a}/reply`, { type: 'unsubscribe' })).status, 200);
  const again = t.contact(j2, { email: 'jane@co.com' });
  await t.post(`/api/jobs/${j2}/queue`, { ids: [again], unsure_ok: true });
  assert.equal(t.row(again).status, 'New');
  assert.equal(t.DB.db.prepare('SELECT reason FROM do_not_contact').get().reason, 'Asked not to be contacted');
});

test('saving templates keeps the old version', async () => {
  const t = setup();
  const j = t.job();
  const before = t.DB.db.prepare('SELECT recruiter_body FROM jobs WHERE id=?').get(j).recruiter_body;
  const fields = Object.fromEntries(TPL9.map(f => [f, 'new ' + f]));
  assert.equal((await t.post(`/api/jobs/${j}/templates`, fields)).status, 200);
  const v = t.DB.db.prepare('SELECT * FROM template_versions WHERE job_id=?').all(j);
  assert.equal(v.length, 1);
  assert.equal(JSON.parse(v[0].fields).recruiter_body, before);
});

test('every routine start is logged, a failed one with its error', async () => {
  const t = setup();
  Object.assign(t.env, { ROUTINE_FIRE_URL: 'https://api.anthropic.com/v1/claude_code/routines/trig_x/fire', ROUTINE_TOKEN: 'tok' });
  const prev = globalThis.fetch;
  let up = true;
  globalThis.fetch = async (url, init) => String(url).includes('/routines/')
    ? (up ? new Response(JSON.stringify({ claude_code_session_url: 'https://claude.ai/s/1' })) : new Response(JSON.stringify({ error: { message: 'limit reached' } }), { status: 429 }))
    : prev(url, init);
  await t.post('/api/leads/run', {});
  up = false;
  await t.post('/api/leads/run', {});
  const runs = t.DB.db.prepare('SELECT kind, ok, error FROM runs ORDER BY id').all().map(r => ({ ...r }));
  assert.deepEqual(runs, [{ kind: 'leads', ok: 1, error: '' }, { kind: 'leads', ok: 0, error: 'Routine fire failed: limit reached' }]);
  assert.deepEqual((await getJson(t, '/api/stats')).runs.map(r => ({ ...r })), [{ kind: 'leads', started: 2, failed: 1 }]);
});

test('domain history gives research each format it tried there, with sends and bounces', async () => {
  const t = setup();
  const j = t.job();
  t.DB.db.prepare("INSERT INTO patterns(domain,pattern,evidence) VALUES('co.com','{first}.{last}','e')").run();
  t.contact(j, { name: 'A B', email: 'a.b@co.com', email_origin: 'pattern', status: 'Bounced', sent_at: '2026-12-01' });
  t.contact(j, { name: 'C D', email: 'c.d@co.com', email_origin: 'pattern', status: 'Sent', sent_at: '2026-12-01' });
  t.contact(j, { name: 'E F', email: 'ef@co.com', email_origin: 'found', status: 'Sent', sent_at: '2026-12-01' });
  const h = await getJson(t, '/api/agent/domain-history?domain=co.com', AGENT);
  assert.equal(h.domain, 'co.com');
  assert.deepEqual(h.formats.map(f => ({ ...f })), [{ pattern: '{first}.{last}', sent: 2, bounced: 1, enough: false }]);
  assert.deepEqual([h.found.sent, h.found.bounced], [1, 0]);
});

test('a built address remembers the format it came from', async () => {
  const t = checkSetup({ key: '' });
  const j = t.job();
  const ann = t.contact(j, { name: 'Ann Lee', email: '' });
  await t.post('/api/patterns', { job_id: j, domain: 'co.com', pattern: '{first}.{last}' });
  assert.deepEqual([t.row(ann).email, t.row(ann).pattern], ['ann.lee@co.com', '{first}.{last}']);
});
