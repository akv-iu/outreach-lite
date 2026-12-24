// Pure helpers shared by the Worker. No I/O here, so they run under `node --test`.

export const clean = (v, n = 5000) => String(v ?? '').trim().slice(0, n);
export const httpUrl = v => { try { const u = new URL(v); return ['https:', 'http:'].includes(u.protocol) ? u.href : ''; } catch { return ''; } };
export const isEmail = v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
export const isDomain = v => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(v);

// Patterns use Hunter's tokens: {first} {last} {f} {l}
export function isValidPattern(p) {
  return typeof p === 'string' && /^(?:[a-z0-9._-]|\{(?:first|last|f|l)\})+$/.test(p) && /\{(?:first|last|f|l)\}/.test(p);
}

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'phd', 'mba']);

export function emailFromPattern(name, pattern, domain) {
  if (!isValidPattern(pattern)) return '';
  const plain = String(name ?? '').split(',')[0]
    .normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[.'’\p{Pd}]/gu, ''); // "Ph.D." -> "phd", "Mary‑Jane" -> "maryjane"
  if (/\p{L}/u.test(plain.replace(/[a-z]/g, ''))) return ''; // letters we can't safely spell (e.g. Ł): no address rather than a wrong one
  const words = plain.replace(/[^a-z]+/g, ' ').split(' ').filter(w => w && !SUFFIXES.has(w));
  if (!words.length) return '';
  const first = words[0], last = words.length > 1 ? words.at(-1) : '';
  if (!last && /\{(?:last|l)\}/.test(pattern)) return '';
  const local = pattern.replace(/\{(first|last|f|l)\}/g, (_, t) => ({ first, last, f: first[0], l: last[0] })[t]);
  return `${local}@${domain}`;
}

export const fillTemplate = (text, name) => String(text ?? '').replaceAll('{first_name}', String(name ?? '').trim().split(/\s+/)[0] || '');
// A personal first line (hook) takes the place of line one: the first sentence after "Hi {first_name},".
// No hook gives the template back unchanged; null when line one can't be found.
// ponytail: line one ends at . ! or ? before a capital or a line break, so "U.S. Bank" inside it would still cut it short.
const LINE_ONE = /^(Hi \{first_name\},[ \t]*\r?\n\s*\n)([^\n]*?[.!?])(?=[ \t]+["'(]?[A-Z]|[ \t]*(?:\r?\n|$))/;
export function applyHook(body, hook) {
  body = String(body ?? '');
  if (!String(hook ?? '').trim()) return body;
  return LINE_ONE.test(body) ? body.replace(LINE_ONE, (_, hi) => hi + String(hook).trim()) : null;
}
const emailWords = text => String(text).split(/\n\s*Best regards/)[0].trim().split(/\s+/).length;
// Why this hook can't go in this email, or '' when it can. It may not push the email past 75 words (unless the template already is).
export function hookProblem(body, hook) {
  if (String(hook).includes('—')) return 'The first line has an em dash';
  const out = applyHook(body, hook);
  if (out === null) return 'Can\'t find line one: the email must start "Hi {first_name}," then a blank line';
  if (emailWords(out) > Math.max(75, emailWords(body))) return 'With this first line the email is over 75 words';
  return '';
}
export const hasPlaceholder = text => /\{[^{}\n]*\}/.test(String(text ?? ''));

export function b64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const wrap = s => (s.match(/.{1,76}/g) || ['']).join('\r\n');
const oneLine = s => String(s ?? '').replace(/[\r\n"]/g, '');
const header = s => /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`;

export function buildMime({ from, to, subject, text, attachment, inReplyTo }) {
  const head = [`From: ${oneLine(from)}`, `To: ${oneLine(to)}`, `Subject: ${header(String(subject ?? ''))}`, 'MIME-Version: 1.0'];
  if (inReplyTo) head.push(`In-Reply-To: ${oneLine(inReplyTo)}`, `References: ${oneLine(inReplyTo)}`);
  const body = ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', wrap(b64(String(text ?? '')))];
  if (!attachment) return [...head, ...body].join('\r\n');
  const bnd = 'b' + crypto.randomUUID().replaceAll('-', '');
  const name = oneLine(attachment.name) || 'resume.pdf';
  return [...head, `Content-Type: multipart/mixed; boundary="${bnd}"`, '',
    `--${bnd}`, ...body,
    `--${bnd}`, `Content-Type: application/pdf; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`, 'Content-Transfer-Encoding: base64', '', wrap(attachment.b64),
    `--${bnd}--`, ''].join('\r\n');
}

// "Delivery delayed" notices come from the mailer daemon too, but the server is still retrying: not a bounce.
export const isDelayNotice = headers => /\bdelay(ed)?\b|will (keep )?(re)?try|not (been )?delivered yet/i
  .test((headers || []).find(h => h.name.toLowerCase() === 'subject')?.value || '');

export function classifyThread(thread, ownerEmail) {
  const owner = String(ownerEmail).toLowerCase();
  let replied = false;
  for (const m of thread?.messages || []) {
    const from = (m.payload?.headers || []).find(h => h.name.toLowerCase() === 'from')?.value?.toLowerCase() || '';
    const addr = (from.match(/<([^>]+)>/)?.[1] ?? from).trim();
    if (/mailer-daemon|postmaster/.test(addr)) { if (isDelayNotice(m.payload?.headers)) continue; return 'Bounced'; }
    if (addr && addr !== owner && !isAutoReply(m.payload?.headers)) replied = true;
  }
  return replied ? 'Replied' : null;
}

// Follow-up 3 (day 21) is the same for everyone.
export const EXIT_FOLLOWUP = "Hi {first_name}, I'll keep this one short: should I keep waiting, or move on? Either way, thanks for your time.";
export const TEMPLATE_FIELDS = ['recruiter_subject', 'recruiter_body', 'engineer_subject', 'engineer_body', 'recruiter_followup', 'engineer_followup', 'value_followup', 'recruiter_linkedin', 'engineer_linkedin'];

export const ROLE_TYPES = ['founder_exec', 'decision_maker', 'program_lead', 'signal_owner', 'recruiter', 'eng_manager', 'technical_ally', 'recent_hire'];

// The keys one person is known by across Jobs and People: LinkedIn profile and email when known; name + company only when neither is.
export function personKeys(p) {
  const li = linkedinProfile(p.linkedin_url || p.source), email = String(p.email || '').trim().toLowerCase();
  const keys = [li && 'li:' + li.split('/in/')[1].toLowerCase(), email && 'email:' + email].filter(Boolean);
  return keys.length ? keys : ['name:' + `${String(p.name || '').trim()}|${String(p.employer ?? p.company ?? '').trim()}`.toLowerCase()];
}

export function validateResults(b) {
  const fail = m => { throw Error(m); };
  const domain = clean(b?.domain, 200).toLowerCase();
  if (!isDomain(domain)) fail('domain must look like example.com');
  if (!['big', 'startup'].includes(b.size_mode)) fail('size_mode must be big or startup');
  let pattern = null;
  if (b.pattern) {
    const count = v => Number.isInteger(v) && v >= 0 ? v : null;
    pattern = { pattern: clean(b.pattern.pattern, 100).toLowerCase(), evidence: clean(b.pattern.evidence, 1000),
      matched: count(b.pattern.matched), sample: count(b.pattern.sample), conflicts: clean(b.pattern.conflicts, 500),
      sources: (Array.isArray(b.pattern.sources) ? b.pattern.sources : []).map(httpUrl).filter(Boolean).slice(0, 10).join('\n') };
    if (!isValidPattern(pattern.pattern)) fail('pattern must use only {first} {last} {f} {l} and a-z 0-9 . _ -');
    if (pattern.matched !== null && pattern.sample !== null && pattern.matched > pattern.sample) fail('pattern.matched cannot be more than pattern.sample');
    // A format with no count of real addresses behind it bounced (quo.com 4 of 8): research must send null instead.
    if (pattern.matched === null || pattern.sample === null || pattern.sample < 1) fail('pattern needs matched and sample (how many real named addresses you saw, and how many fit); with no real addresses send pattern: null');
    // The 80% rule is enforced here, not only in the instructions (Virtusa saved 4 of 10 and 20 of 34 sent bounced): a weak format is dropped,
    // so no address is built from it and Akshay picks addresses one by one.
    if (pattern.matched / pattern.sample < 0.8) pattern = null;
  }
  const templates = {};
  for (const f of TEMPLATE_FIELDS) templates[f] = clean(b.templates?.[f], 10000) || fail(`templates.${f} required`);
  // LinkedIn caps a connection note at 300 characters; check it with a longish first name filled in.
  for (const f of ['recruiter_linkedin', 'engineer_linkedin']) {
    if (fillTemplate(templates[f], 'Alexandra').length > 300) fail(`templates.${f} must be 300 characters or less with a name filled in`);
    if (templates[f].includes('\u2014')) fail(`templates.${f} has an em dash`);
  }
  if (!Array.isArray(b.contacts) || b.contacts.length > 40) fail('contacts must be an array of 0-40 people');
  const contacts = b.contacts.map((c, i) => {
    if (!['recruiter', 'engineer'].includes(c.kind)) fail(`contact ${i}: kind must be recruiter or engineer`);
    const source = httpUrl(c.source) || fail(`contact ${i}: source URL required`);
    const r = { kind: c.kind, name: clean(c.name, 200), role: clean(c.role, 300), employer: clean(c.employer, 200), source, reason: clean(c.reason, 1000), location: clean(c.location, 200) };
    if (!r.name || !r.role || !r.employer || !r.reason) fail(`contact ${i}: name, role, employer, reason required`);
    const email = clean(c.email, 254).toLowerCase();
    r.email = isEmail(email) ? email : '';
    r.email_source = r.email ? httpUrl(c.email_source) : ''; // the public page showing this address, if research found it published
    // Why this person, how close, and proof they work there now. kind stays recruiter/engineer so templates don't change.
    const role_type = clean(c.role_type, 40);
    if (role_type && !ROLE_TYPES.includes(role_type)) fail(`contact ${i}: role_type must be one of ${ROLE_TYPES.join(', ')}`);
    r.role_type = role_type;
    r.rank = Number.isInteger(c.rank) && c.rank >= 0 && c.rank <= 100 ? c.rank : null;
    r.rank_why = clean(c.rank_why, 300);
    r.employment = ['confirmed', 'uncertain'].includes(c.employment) ? c.employment : '';
    r.evidence_url = httpUrl(c.evidence_url);
    if (r.employment === 'confirmed' && !r.evidence_url) fail(`contact ${i}: employment confirmed needs evidence_url`);
    r.evidence_date = /^\d{4}-\d{2}(-\d{2})?$/.test(c.evidence_date) ? c.evidence_date : '';
    // A personal first line, only for the people who matter most (rank 70+), and only with the page it comes from.
    r.hook = r.rank >= 70 ? clean(c.hook, 1000) : '';
    r.hook_url = r.hook ? httpUrl(c.hook_url) || fail(`contact ${i}: hook needs hook_url, the page it comes from`) : '';
    if (r.hook) { const why = hookProblem(templates[`${r.kind}_body`], r.hook); if (why) fail(`contact ${i}: ${why}`); }
    return r;
  });
  const fit = Number.isInteger(b.fit) && b.fit >= 0 && b.fit <= 100 ? b.fit : null;
  return { domain, size_mode: b.size_mode, pattern, templates, contacts, fit, fit_notes: clean(b.fit_notes, 1000) };
}

// Which mail service a company uses, from its MX hosts. Microsoft 365 bounces arrive up to ~30 minutes late; Google's within a minute.
export function providerFromMx(hosts) {
  const all = hosts.join(' ').toLowerCase();
  if (/outlook\.com|office365|microsoft/.test(all)) return 'microsoft';
  if (/google\.com|googlemail\.com/.test(all)) return 'google';
  return 'other';
}

// How many of Hunter's real, named addresses this format would have produced. Low = the company mixes formats.
export function formatStrength(pattern, domain, emails) {
  const named = (emails || []).filter(e => e.first_name && e.last_name && e.value);
  const matched = named.filter(e => emailFromPattern(`${e.first_name} ${e.last_name}`, pattern, domain) === e.value.toLowerCase()).length;
  return { matched, total: named.length };
}

// How well real addresses back a format, from Hunter's cached answer and research's own count ({matched, total} each).
// 3+ addresses under 80% anywhere is weak: a company that mixes formats bounces most built addresses (Virtusa: 20 of 28).
export function formatEvidence(hunter, research) {
  const all = [hunter, research].filter(x => x && x.total > 0);
  if (all.some(x => x.total >= 3 && x.matched / x.total < 0.8)) return 'weak';
  if (all.some(x => x.total >= 3)) return 'strong';
  return all.some(x => x.matched > 0) ? 'thin' : 'none';
}

// Names a format can't map with confidence: hyphens, apostrophes, particles or middle names, nicknames, initials, one word.
export function nameIsUncertain(name) {
  const raw = String(name ?? '').split(',')[0];
  if (/[\p{Pd}'’"“”()]/u.test(raw)) return true;
  const plain = raw.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\./g, '');
  if (/\p{L}/u.test(plain.replace(/[a-z]/g, ''))) return true;
  const words = plain.split(/\s+/).filter(w => w && !SUFFIXES.has(w));
  return words.length !== 2 || words.some(w => w.length < 2);
}

// One label per address. Where it came from (published, Hunter, typed) is separate from how sure a built one is.
// ctx: { evidence: formatEvidence(...), check: the one Hunter check for this format, acceptAll, bouncedBefore }
export function addressClass(c, ctx = {}) {
  if (!c.email) return '';
  if (c.status === 'Bounced' || ctx.bouncedBefore) return 'bounced';
  if (c.email_origin !== 'pattern') return { published: 'published', found: 'hunter' }[c.email_origin] || 'manual';
  if (ctx.check === 'invalid') return 'weak';
  if (ctx.acceptAll || ctx.check === 'accept_all' || nameIsUncertain(c.name)) return 'unsure';
  return ctx.evidence === 'strong' || ctx.check === 'valid' ? 'strong' : 'weak';
}

// Out-of-office and other automatic answers (RFC 3834 Auto-Submitted, X-Autoreply). Bounce notices carry these too, so check bounces first.
export function isAutoReply(headers) {
  const get = n => (headers || []).find(h => h.name.toLowerCase() === n)?.value?.trim().toLowerCase() || '';
  const auto = get('auto-submitted');
  return (auto !== '' && auto !== 'no') || get('x-autoreply') !== '';
}

// Startup leads from the morning run: one per company, roles checked on the company's job board are "verified".
export function validateLeads(b) {
  const fail = m => { throw Error(m); };
  if (!Array.isArray(b?.leads) || b.leads.length > 60) fail('leads must be an array of 0-60');
  return b.leads.map((x, i) => {
    const domain = clean(x.domain, 200).toLowerCase();
    if (!isDomain(domain)) fail(`lead ${i}: domain must look like example.com`);
    const company = clean(x.company, 200), why = clean(x.why, 500);
    if (!company || !why) fail(`lead ${i}: company and why required`);
    if (!Number.isInteger(x.fit) || x.fit < 0 || x.fit > 100) fail(`lead ${i}: fit must be 0-100`);
    const roles = (Array.isArray(x.roles) ? x.roles : []).slice(0, 10).map(r => ({
      title: clean(r.title, 200), url: httpUrl(r.url), verified: r.verified === true, years: clean(r.years, 40),
      posted_at: isNaN(Date.parse(r.posted_at)) ? '' : new Date(r.posted_at).toISOString(), repost: r.repost === true })).filter(r => r.title);
    return { domain, company, why, source_url: httpUrl(x.source_url), location: clean(x.location, 60), fit: x.fit, fit_notes: clean(x.fit_notes, 1000), roles };
  });
}

// People to connect with, from the daily people run. Links are normalized so the same profile dedupes.
export const PEOPLE_KINDS = ['founder', 'recruiter', 'manager', 'engineer'], PEOPLE_ACTIONS = ['connect_note', 'follow', 'engage', 'email'];
export const linkedinProfile = v => {
  try { const m = new URL(String(v).trim()).pathname.toLowerCase().match(/^\/in\/([^/]+)\/?$/); return m && /linkedin\.com$/i.test(new URL(String(v).trim()).hostname) ? `https://www.linkedin.com/in/${m[1]}` : ''; } catch { return ''; }
};
export function validatePeople(b) {
  const fail = m => { throw Error(m); };
  if (!Array.isArray(b?.people) || b.people.length > 15) fail('people must be an array of 0-15');
  return b.people.map((x, i) => {
    const linkedin_url = linkedinProfile(x.linkedin_url), name = clean(x.name, 120), company = clean(x.company, 200), note = clean(x.note, 1000);
    if (!linkedin_url) fail(`person ${i}: linkedin_url must be a linkedin.com/in/ profile`);
    if (!name || !company || !clean(x.reason)) fail(`person ${i}: name, company and reason required`);
    if (!PEOPLE_KINDS.includes(x.kind)) fail(`person ${i}: kind must be one of ${PEOPLE_KINDS.join(', ')}`);
    if (!PEOPLE_ACTIONS.includes(x.action)) fail(`person ${i}: action must be one of ${PEOPLE_ACTIONS.join(', ')}`);
    if (!note || note.length > 300) fail(`person ${i}: note required, at most 300 characters`);
    return { name, role: clean(x.role, 200), company, kind: x.kind, location: clean(x.location, 80), linkedin_url,
      reason: clean(x.reason, 600), signals: clean(x.signals, 600), activity: clean(x.activity, 200), note, action: x.action };
  });
}

// Weekly post drafts. An entry without enough evidence carries a question for the user instead of a draft.
export function validatePosts(b) {
  const fail = m => { throw Error(m); };
  if (!Array.isArray(b?.posts) || b.posts.length > 3) fail('posts must be an array of 0-3');
  return b.posts.map((x, i) => {
    const idea = clean(x.idea, 300), draft = clean(x.draft, 3000), question = clean(x.question, 1000);
    if (!idea) fail(`post ${i}: idea required`);
    if (!draft && !question) fail(`post ${i}: needs a draft or a question`);
    const tags = (Array.isArray(x.hashtags) ? x.hashtags : String(x.hashtags ?? '').split(',')).map(h => clean(h, 60)).filter(Boolean);
    if (tags.length > 5) fail(`post ${i}: at most 5 hashtags`);
    return { idea, why: clean(x.why, 1000), evidence: clean(x.evidence, 2000), audience: clean(x.audience, 500), draft, question,
      media: clean(x.media, 500), hashtags: tags.join(', '), mentions: clean(x.mentions, 500) };
  });
}

// ---------- emerging opportunities (no posting yet) ----------
export const OPP_STATUSES = ['active', 'upcoming', 'recurring_unknown', 'historical', 'signal', 'insufficient', 'closed'];
export const OPP_CATEGORIES = ['program', 'team', 'product', 'hiring_statement', 'funding', 'other'];
export const OPP_STATES = ['new', 'interesting', 'contacted', 'monitoring', 'dismissed', 'applied'];
const FILLER = new Set(['the', 'a', 'an', 'of', 'for', 'at', 'and', 'program', 'programme', 'initiative', 'team']);
// One key per initiative however it's worded: "Forward Deployed Engineer Program" = "forward-deployed engineering programme".
export const initiativeKey = text => String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ')
  .filter(w => w && !FILLER.has(w)).map(w => w.length > 5 && w.endsWith('ing') ? w.slice(0, -3) : w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w).join(' ');

const DATE = /^\d{4}-\d{2}(-\d{2})?$/;
// What an investigation found, checked so a guess can't pass as an opening. `prev` is the saved version, on a recheck.
export function validateOpportunity(b, prev = null) {
  const fail = m => { throw new Error(m); };
  if (!b || typeof b !== 'object') fail('Body must be an object');
  const list = (v, name) => (Array.isArray(v) ? v : v ? fail(`${name} must be a list`) : []).slice(0, 20).map(s => clean(s, 500)).filter(Boolean);
  const o = {
    company: clean(b.company, 200) || fail('company required'),
    domain: clean(b.domain, 253).toLowerCase(),
    initiative: clean(b.initiative, 300) || fail('initiative required'),
    category: OPP_CATEGORIES.includes(b.category) ? b.category : fail(`category must be one of ${OPP_CATEGORIES.join(', ')}`),
    status: OPP_STATUSES.includes(b.status) ? b.status : fail(`status must be one of ${OPP_STATUSES.join(', ')}`),
    summary: clean(b.summary, 2000),
    confirmed: list(b.confirmed, 'confirmed'), inferred: list(b.inferred, 'inferred'), unknown: list(b.unknown, 'unknown'),
    roles: list(b.roles, 'roles'),
    evidence: (Array.isArray(b.evidence) ? b.evidence : []).slice(0, 20).map((e, i) => ({
      url: httpUrl(e?.url) || fail(`evidence ${i}: url must be an http link`),
      date: DATE.test(e?.date) ? e.date : '', claim: clean(e?.claim, 300),
    })),
    recurrence: clean(b.recurrence, 500),
    next_intake: !b.next_intake ? '' : DATE.test(b.next_intake) ? b.next_intake : fail('next_intake must be a date like 2027-03, or empty when unknown'),
    apply_url: httpUrl(b.apply_url),
    fit: Number.isInteger(b.fit) && b.fit >= 0 && b.fit <= 100 ? b.fit : null,
    fit_notes: clean(b.fit_notes, 1000), eligibility: clean(b.eligibility, 500), next_action: clean(b.next_action, 500),
  };
  if (o.domain && !isDomain(o.domain)) fail('domain must look like acme.com');
  o.initiative_key = initiativeKey(o.initiative);
  if (o.status !== 'insufficient' && !o.evidence.length) fail('evidence required (or status insufficient)');
  if (o.status === 'active' && !o.apply_url) fail('active needs apply_url, the live application page');
  if ((o.status === 'upcoming' || o.next_intake) && !o.evidence.some(e => e.date)) fail('upcoming and next_intake need dated evidence that says so');
  if (o.category === 'funding' && !['signal', 'insufficient', 'closed'].includes(o.status)) fail('Funding alone is a signal, not an opening: status must be signal');
  if (prev?.status === 'historical' && o.status === 'active') {
    const seen = new Set((prev.evidence || []).map(e => e.url));
    if (!o.evidence.some(e => !seen.has(e.url))) fail('A historical program needs new evidence before it can be active');
  }
  return o;
}
