// Google OAuth + Gmail REST calls. Each call is one subrequest.
import { b64 } from './lib.js';

export const SCOPES = 'openid email https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.metadata';
// Google lets people untick each Gmail box on the consent screen, so check what was actually granted.
const GMAIL_SCOPES = { 'https://www.googleapis.com/auth/gmail.send': 'send email', 'https://www.googleapis.com/auth/gmail.metadata': 'see replies and bounces' };
export const missingScopes = granted => Object.keys(GMAIL_SCOPES).filter(s => !granted.split(' ').includes(s)).map(s => GMAIL_SCOPES[s]);
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';

export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const relogin = () => new HttpError(401, 'Sign in with Google again');

export function loginUrl(env, state) {
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: env.APP_URL + '/auth/callback', response_type: 'code',
    scope: SCOPES, access_type: 'offline', prompt: 'consent', state,
  });
}

async function token(env, params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, ...params }),
  });
  const d = await r.json();
  if (d.error === 'invalid_grant') throw relogin();
  if (!r.ok) throw new HttpError(502, 'Google: ' + (d.error_description || d.error));
  return d;
}

export async function exchangeCode(env, code) {
  const d = await token(env, { code, grant_type: 'authorization_code', redirect_uri: env.APP_URL + '/auth/callback' });
  // The id_token comes straight from Google over TLS, so reading its payload is enough here.
  let p = d.id_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
  p += '='.repeat((4 - p.length % 4) % 4);
  const claims = JSON.parse(atob(p));
  return { email: claims.email_verified ? claims.email : '', refresh_token: d.refresh_token, access_token: d.access_token, expires_in: d.expires_in, scope: d.scope || '' };
}

export async function accessToken(env) {
  const a = await env.DB.prepare('SELECT * FROM auth WHERE id=1').first();
  if (!a) throw relogin();
  if (a.access_token && a.expires_at > Date.now() + 60000) return a.access_token;
  const d = await token(env, { refresh_token: a.refresh_token, grant_type: 'refresh_token' });
  await env.DB.prepare('UPDATE auth SET access_token=?, expires_at=?, scopes=COALESCE(?, scopes) WHERE id=1').bind(d.access_token, Date.now() + d.expires_in * 1000, d.scope ?? null).run();
  return d.access_token;
}

async function gmail(tok, url, init = {}) {
  const r = await fetch(url, { ...init, headers: { Authorization: 'Bearer ' + tok, ...init.headers } });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401) throw relogin();
  // Gmail's per-minute limit per account (429, or 403 "rate limit"/"quota"): nothing was done, so it is safe to try again shortly.
  if (r.status === 429 || (r.status === 403 && /rate ?limit|quota/i.test(d.error?.message || '')))
    throw new HttpError(429, 'Gmail is busy (too many requests this minute); try again in a minute.');
  if (!r.ok) throw new HttpError(r.status === 404 ? 404 : 502, 'Gmail: ' + (d.error?.message || r.status));
  return d;
}

export const gmailSend = (tok, mime) => gmail(tok, 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media',
  { method: 'POST', headers: { 'Content-Type': 'message/rfc822' }, body: mime });

export const gmailReply = (tok, mime, threadId) => gmail(tok, GMAIL + '/messages/send', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ raw: b64(mime).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), threadId }),
});

// Inbox changes since a history id: catches bounces and replies even when Gmail doesn't thread them with the original.
export const gmailProfile = tok => gmail(tok, GMAIL + '/profile');
export const gmailHistory = (tok, start) => gmail(tok, `${GMAIL}/history?startHistoryId=${start}&historyTypes=messageAdded&maxResults=100`);
export const gmailMessageMeta = (tok, id) => gmail(tok, `${GMAIL}/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=X-Failed-Recipients&metadataHeaders=Auto-Submitted&metadataHeaders=X-Autoreply`);

export const gmailThread = (tok, threadId) => gmail(tok, `${GMAIL}/threads/${threadId}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Auto-Submitted&metadataHeaders=X-Autoreply`);

// Message-ID and Subject of a sent message, so a follow-up threads correctly even if the template changed since.
export async function gmailHeaders(tok, id) {
  const m = await gmail(tok, `${GMAIL}/messages/${id}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=Subject`);
  const get = n => (m.payload?.headers || []).find(h => h.name.toLowerCase() === n)?.value || '';
  return { messageId: get('message-id'), subject: get('subject') };
}
