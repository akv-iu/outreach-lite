// Outreach Lite Worker: static dashboard is served from public/ by Cloudflare; everything else lands here.
import { HttpError, loginUrl, exchangeCode } from './google.js';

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

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path.startsWith('/api/agent/')) {
        if (!env.AGENT_TOKEN || req.headers.get('authorization') !== `Bearer ${env.AGENT_TOKEN}`) fail(401, 'Bad agent token');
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
