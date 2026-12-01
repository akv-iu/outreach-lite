// Route-level checks: real worker.js against an in-memory SQLite stand-in for D1, with Google/Gmail mocked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.js';

function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const hooks = { failRun: null, override: null };
  const io = () => new Promise(r => setTimeout(r, 1)); // D1 is a network call; let concurrent requests interleave
  const stmt = (sql, args = []) => ({
    sql, bind: (...a) => stmt(sql, a),
    first: async () => { await io(); const o = hooks.override?.(sql); return o ? o.value : db.prepare(sql).get(...args) ?? null; },
    all: async () => { await io(); return { results: db.prepare(sql).all(...args) }; },
    run: async () => {
      await io();
      if (hooks.failRun?.test(sql)) { hooks.failRun = null; throw new Error('D1 unavailable'); }
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  return { db, hooks, prepare: sql => stmt(sql), batch: async list => { const out = []; for (const s of list) out.push(await s.run()); return out; } };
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
    if (url.includes('format=metadata')) return ok({ payload: { headers: [{ name: 'Message-ID', value: '<a@b>' }, { name: 'Subject', value: 'Hi Jane' }] } });
    return new Response('{}', { status: 404 });
  };
  const exp = String(Date.now() + 3600e3);
  const cookie = `s=${exp}.${createHmac('sha256', 'k').update(exp).digest('hex')}`;
  const post = (path, body = {}, headers = { cookie }) => worker.fetch(new Request('https://app' + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }), env);
  const row = id => DB.db.prepare('SELECT * FROM contacts WHERE id=?').get(id);
  const sends = () => calls.filter(u => u.includes('/messages/send')).length;
  return { DB, env, cookie, job, contact, post, row, sends, calls };
}
const replyThread = { messages: [{ payload: { headers: [{ name: 'From', value: OWNER }] } }, { payload: { headers: [{ name: 'From', value: 'Jane <jane@co.com>' }] } }] };

test('same address in two jobs sent concurrently goes out once', async () => {
  const t = setup();
  const a = t.contact(t.job()), b = t.contact(t.job());
  const res = await Promise.all([t.post(`/api/contacts/${a}/send`), t.post(`/api/contacts/${b}/send`)]);
  assert.deepEqual(res.map(r => r.status).sort(), [200, 409]);
  assert.equal(t.sends(), 1);
});

test('if saving fails after Gmail accepted, the contact is not sendable again', async () => {
  const t = setup();
  const a = t.contact(t.job());
  t.DB.hooks.failRun = /status='Sent'/;
  assert.notEqual((await t.post(`/api/contacts/${a}/send`)).status, 200);
  assert.equal(t.row(a).status, 'Sending');
  assert.equal((await t.post(`/api/contacts/${a}/send`)).status, 409);
  assert.equal(t.sends(), 1);
});

test('a definite Gmail rejection releases the claim', async () => {
  const t = setup();
  const a = t.contact(t.job());
  t.DB.db.prepare('UPDATE auth SET access_token=?, expires_at=0').run('');
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  const r = await t.post(`/api/contacts/${a}/send`);
  assert.equal(r.status, 401);
  assert.equal(t.row(a).status, 'New');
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

test('profile stores where the user lives, and contacts keep their location', async () => {
  const t = setup();
  const get = path => worker.fetch(new Request('https://app' + path, { headers: { cookie: t.cookie } }), t.env).then(r => r.json());
  assert.equal((await t.post('/api/profile', { location: 'Provo, UT', signature_name: 'A' })).status, 200);
  assert.equal((await get('/api/profile')).location, 'Provo, UT');
  const j = t.job();
  const T = ['recruiter_subject', 'recruiter_body', 'engineer_subject', 'engineer_body', 'recruiter_followup', 'engineer_followup'];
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
  const T = ['recruiter_subject', 'recruiter_body', 'engineer_subject', 'engineer_body', 'recruiter_followup', 'engineer_followup'];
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

test('a re-run does not add the same person twice to a job', async () => {
  const t = setup();
  const j = t.job();
  t.contact(j, { name: 'Aayush Shah', source: 'https://www.linkedin.com/in/aayushshah15/' });
  const T = ['recruiter_subject', 'recruiter_body', 'engineer_subject', 'engineer_body', 'recruiter_followup', 'engineer_followup'];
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
  return { ...t, opts, hits, get, agent };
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
