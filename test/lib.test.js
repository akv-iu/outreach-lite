import test from 'node:test';
import assert from 'node:assert/strict';
import { providerFromMx, formatStrength, isValidPattern, emailFromPattern, fillTemplate, hasPlaceholder, buildMime, classifyThread, validateResults, validatePeople, validatePosts } from '../src/lib.js';

test('emailFromPattern builds addresses from Hunter-style tokens', () => {
  assert.equal(emailFromPattern('Jane Doe', '{first}.{last}', 'stripe.com'), 'jane.doe@stripe.com');
  assert.equal(emailFromPattern('Jane Doe', '{f}{last}', 'stripe.com'), 'jdoe@stripe.com');
  assert.equal(emailFromPattern('Jane Doe', '{first}{l}', 'stripe.com'), 'janed@stripe.com');
});

test('emailFromPattern normalizes accents, hyphens and suffixes', () => {
  assert.equal(emailFromPattern('José Núñez', '{first}{last}', 'x.com'), 'josenunez@x.com');
  assert.equal(emailFromPattern('Mary-Jane Smith', '{first}.{last}', 'x.com'), 'maryjane.smith@x.com');
  assert.equal(emailFromPattern('Jane Doe, PhD', '{first}.{last}', 'x.com'), 'jane.doe@x.com');
  assert.equal(emailFromPattern('Jane Doe Jr.', '{first}.{last}', 'x.com'), 'jane.doe@x.com');
});

test('emailFromPattern returns empty when a last name is needed but missing', () => {
  assert.equal(emailFromPattern('Cher', '{first}.{last}', 'x.com'), '');
  assert.equal(emailFromPattern('Cher', '{first}', 'x.com'), 'cher@x.com');
  assert.equal(emailFromPattern('', '{first}', 'x.com'), '');
});

test('emailFromPattern handles dotted suffixes, unicode hyphens and unsupported letters', () => {
  assert.equal(emailFromPattern('Jane Doe Ph.D.', '{first}.{last}', 'x.com'), 'jane.doe@x.com');
  assert.equal(emailFromPattern('Mary‑Jane Smith', '{first}.{last}', 'x.com'), 'maryjane.smith@x.com');
  assert.equal(emailFromPattern('Jane Q. Doe', '{first}.{last}', 'x.com'), 'jane.doe@x.com');
  assert.equal(emailFromPattern('Łukasz Nowak', '{first}.{last}', 'x.com'), '');
});

test('hasPlaceholder catches any brace placeholder', () => {
  for (const t of ['Role {role2}', 'Hi {first-name}', 'At {company.name}', 'Dear {Company Name}']) assert.equal(hasPlaceholder(t), true, t);
});

test('isValidPattern accepts token patterns only', () => {
  assert.equal(isValidPattern('{first}.{last}'), true);
  assert.equal(isValidPattern('{f}{last}'), true);
  assert.equal(isValidPattern('first.last'), false);
  assert.equal(isValidPattern('{first}@x.com'), false);
  assert.equal(isValidPattern('{middle}'), false);
  assert.equal(isValidPattern(''), false);
});

test('fillTemplate and hasPlaceholder', () => {
  assert.equal(fillTemplate('Hi {first_name},', 'Jane Doe'), 'Hi Jane,');
  assert.equal(hasPlaceholder('Hi {name}'), true);
  assert.equal(hasPlaceholder('Hi Jane'), false);
});

test('buildMime with attachment is multipart with CRLF', () => {
  const m = buildMime({ from: 'me@gmail.com', to: 'a@b.com', subject: 'Hello', text: 'Body', attachment: { name: 'resume.pdf', b64: 'A'.repeat(200) } });
  assert.match(m, /^From: me@gmail\.com\r\n/m);
  assert.match(m, /To: a@b\.com\r\n/);
  assert.match(m, /Content-Type: multipart\/mixed; boundary=/);
  assert.match(m, /filename="resume\.pdf"/);
  assert.ok(!/[^\r]\n/.test(m), 'every newline is CRLF');
  assert.ok(m.split('\r\n').every(l => l.length <= 998), 'no overlong lines');
});

test('buildMime reply headers and encoded subject', () => {
  const r = buildMime({ from: 'me@gmail.com', to: 'a@b.com', subject: 'Re: Hi', text: 'x', inReplyTo: '<a@b>' });
  assert.match(r, /In-Reply-To: <a@b>\r\n/);
  assert.match(r, /References: <a@b>\r\n/);
  assert.doesNotMatch(r, /multipart/);
  const u = buildMime({ from: 'me@gmail.com', to: 'a@b.com', subject: 'Héllo', text: 'x' });
  assert.match(u, /Subject: =\?UTF-8\?B\?/);
});

const thread = (...froms) => ({ messages: froms.map(v => ({ payload: { headers: [{ name: 'From', value: v }] } })) });

test('classifyThread detects replies and bounces', () => {
  const me = 'me@gmail.com';
  assert.equal(classifyThread(thread('Me <me@gmail.com>'), me), null);
  assert.equal(classifyThread(thread('Me <me@gmail.com>', 'Jane <jane@stripe.com>'), me), 'Replied');
  assert.equal(classifyThread(thread('Me <me@gmail.com>', 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>'), me), 'Bounced');
  assert.equal(classifyThread(thread('Me <ME@Gmail.com>'), me), null);
});

const valid = () => ({
  domain: 'Stripe.com', size_mode: 'big', pattern: { pattern: '{first}{last}', evidence: 'Hunter' },
  templates: { recruiter_subject: 's', recruiter_body: 'b', engineer_subject: 's', engineer_body: 'b', recruiter_followup: 'f', engineer_followup: 'f', value_followup: 'f', recruiter_linkedin: 'Hi {first_name}, l', engineer_linkedin: 'Hi {first_name}, l' },
  contacts: [{ kind: 'recruiter', name: 'Jane Doe', role: 'Recruiter', employer: 'Stripe', source: 'https://www.linkedin.com/in/jane', reason: 'Hires engineers' }],
});

test('validateResults wants both LinkedIn notes, each 300 characters at most with a name in and no em dash', () => {
  const b = valid(); delete b.templates.engineer_linkedin;
  assert.throws(() => validateResults(b), /templates.engineer_linkedin required/);
  const long = valid(); long.templates.recruiter_linkedin = 'Hi {first_name}, ' + 'x'.repeat(290);
  assert.throws(() => validateResults(long), /recruiter_linkedin.*300/);
  const dash = valid(); dash.templates.engineer_linkedin = 'Hi {first_name} \u2014 hello';
  assert.throws(() => validateResults(dash), /engineer_linkedin.*em dash/);
  const fits = valid(); fits.templates.recruiter_linkedin = 'Hi {first_name}, ' + 'x'.repeat(270);
  assert.equal(validateResults(fits).templates.recruiter_linkedin.length, 287);
});

test('validateResults accepts and normalizes a valid body', () => {
  const r = validateResults(valid());
  assert.equal(r.domain, 'stripe.com');
  assert.equal(r.contacts.length, 1);
  assert.equal(r.contacts[0].email, '');
});

test('validateResults keeps an optional contact location', () => {
  const b = valid(); b.contacts[0].location = '  Salt Lake City, UT ';
  assert.equal(validateResults(b).contacts[0].location, 'Salt Lake City, UT');
  assert.equal(validateResults(valid()).contacts[0].location, '');
});

test('validateResults rejects bad contacts', () => {
  const noSource = valid(); delete noSource.contacts[0].source;
  assert.throws(() => validateResults(noSource), /source/);
  const badKind = valid(); badKind.contacts[0].kind = 'manager';
  assert.throws(() => validateResults(badKind), /kind/);
  const tooMany = valid(); tooMany.contacts = Array.from({ length: 41 }, (_, i) => ({ ...valid().contacts[0], source: 'https://x.com/' + i }));
  assert.throws(() => validateResults(tooMany), /40/);
});

test('mail provider comes from the MX hosts', () => {
  assert.equal(providerFromMx(['10 oxy-com.mail.protection.outlook.com.']), 'microsoft');
  assert.equal(providerFromMx(['1 aspmx.l.google.com.', '5 alt1.aspmx.l.google.com.']), 'google');
  assert.equal(providerFromMx(['10 mx1.pphosted.com.']), 'other');
  assert.equal(providerFromMx([]), 'other');
});

test('format strength counts how many real addresses the format would have produced', () => {
  const emails = [
    { value: 'lalatendum@virtusa.com', first_name: 'Lalatendu', last_name: 'Mishra' },
    { value: 'cbinwani@virtusa.com', first_name: 'Chandrakant', last_name: 'Binwani' },
    { value: 'tgardam@virtusa.com', first_name: 'Tom', last_name: 'Gardam' },
    { value: 'hr@virtusa.com', first_name: null, last_name: null },
  ];
  assert.deepEqual(formatStrength('{first}{l}', 'virtusa.com', emails), { matched: 1, total: 3 });
  assert.deepEqual(formatStrength('{f}{last}', 'virtusa.com', emails), { matched: 2, total: 3 });
  assert.deepEqual(formatStrength('{first}', 'x.com', []), { matched: 0, total: 0 });
});

test('thread check: auto-replies are not replies, but a bounce still counts', () => {
  const ooo = { messages: [{ payload: { headers: [{ name: 'From', value: 'me@x.com' }] } }, { payload: { headers: [{ name: 'From', value: 'Ann <ann@co.com>' }, { name: 'Auto-Submitted', value: 'auto-replied' }] } }] };
  assert.equal(classifyThread(ooo, 'me@x.com'), null);
  const dsn = { messages: [{ payload: { headers: [{ name: 'From', value: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>' }, { name: 'Auto-Submitted', value: 'auto-replied' }] } }] };
  assert.equal(classifyThread(dsn, 'me@x.com'), 'Bounced');
});

const person = (o = {}) => ({ name: 'Ana Ruiz', role: 'CTO', company: 'Acme', kind: 'founder', linkedin_url: 'https://www.linkedin.com/in/ana-ruiz', reason: 'r', note: 'hi', action: 'connect_note', ...o });
test('validatePeople normalizes LinkedIn links and rejects bad people', () => {
  assert.equal(validatePeople({ people: [person({ linkedin_url: 'HTTP://LinkedIn.com/in/Jane-Doe/?utm=x' })] })[0].linkedin_url, 'https://www.linkedin.com/in/jane-doe');
  assert.throws(() => validatePeople({ people: [person({ linkedin_url: 'https://www.linkedin.com/company/acme' })] }));
  assert.throws(() => validatePeople({ people: [person({ note: 'x'.repeat(301) })] }));
  assert.throws(() => validatePeople({ people: [person({ kind: 'ceo' })] }));
  assert.throws(() => validatePeople({ people: [person({ action: 'dm' })] }));
  assert.throws(() => validatePeople({ people: Array(16).fill(person()) }));
});
test('validatePosts needs a draft or a question', () => {
  assert.throws(() => validatePosts({ posts: [{ idea: 'i' }] }));
  assert.equal(validatePosts({ posts: [{ idea: 'i', question: 'what happened?' }] }).length, 1);
  assert.throws(() => validatePosts({ posts: Array(4).fill({ idea: 'i', draft: 'd' }) }));
});
