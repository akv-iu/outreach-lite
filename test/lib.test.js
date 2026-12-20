import test from 'node:test';
import assert from 'node:assert/strict';
import { providerFromMx, formatStrength, isValidPattern, emailFromPattern, fillTemplate, hasPlaceholder, buildMime, classifyThread, validateResults, validatePeople, validatePosts, formatEvidence, nameIsUncertain, addressClass, personKeys, ROLE_TYPES, applyHook, hookProblem, initiativeKey, validateOpportunity } from '../src/lib.js';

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
  domain: 'Stripe.com', size_mode: 'big', pattern: { pattern: '{first}{last}', evidence: 'Hunter: 7 of 8 match', matched: 7, sample: 8 },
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

// ---------- email evidence (Phase 1) ----------
test('a mailer-daemon delay notice is not a bounce; a failure notice is', () => {
  const me = 'me@gmail.com';
  const dsn = subject => ({ messages: [{ payload: { headers: [{ name: 'From', value: me }] } },
    { payload: { headers: [{ name: 'From', value: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>' }, { name: 'Subject', value: subject }] } }] });
  assert.equal(classifyThread(dsn('Delivery Status Notification (Delay)'), me), null);
  assert.equal(classifyThread(dsn('Delivery delayed: hello'), me), null);
  assert.equal(classifyThread(dsn('Delivery Status Notification (Failure)'), me), 'Bounced');
  assert.equal(classifyThread(dsn('Undeliverable: hello'), me), 'Bounced');
});

test('formatEvidence: strong needs 3+ real addresses at 80%+, any 3+ sample under 80% is weak, 1-2 matches is thin', () => {
  assert.equal(formatEvidence({ matched: 4, total: 5 }, { matched: 0, total: 0 }), 'strong');
  assert.equal(formatEvidence({ matched: 0, total: 0 }, { matched: 8, total: 10 }), 'strong');
  assert.equal(formatEvidence({ matched: 1, total: 5 }, { matched: 8, total: 10 }), 'weak');
  assert.equal(formatEvidence({ matched: 2, total: 2 }, { matched: 0, total: 0 }), 'thin');
  assert.equal(formatEvidence({ matched: 0, total: 2 }, { matched: 0, total: 0 }), 'none');
  assert.equal(formatEvidence({ matched: 0, total: 0 }, { matched: 0, total: 0 }), 'none');
});

test('nameIsUncertain flags names a format cannot map reliably', () => {
  for (const n of ['Jane Doe', 'José Núñez', 'Bob Smith Jr.']) assert.equal(nameIsUncertain(n), false, n);
  for (const n of ['Mary-Jane Watson', "Conor O'Brien", 'Jane van der Berg', 'Robert "Bob" Smith', 'Madonna', 'J. Smith', 'Łukasz Nowak', 'William (Bill) Gates'])
    assert.equal(nameIsUncertain(n), true, n);
});

test('addressClass keeps where an address came from separate from how sure the format is', () => {
  const built = { email: 'jane.doe@co.com', email_origin: 'pattern', name: 'Jane Doe', status: 'New' };
  assert.equal(addressClass({ ...built, email_origin: 'published' }, {}), 'published');
  assert.equal(addressClass({ ...built, email_origin: 'found' }, {}), 'hunter');
  assert.equal(addressClass({ ...built, email_origin: 'manual' }, {}), 'manual');
  assert.equal(addressClass(built, { evidence: 'strong' }), 'strong');
  assert.equal(addressClass(built, { evidence: 'thin', check: 'valid' }), 'strong');
  assert.equal(addressClass(built, { evidence: 'thin' }), 'weak');
  assert.equal(addressClass(built, { evidence: 'strong', acceptAll: true }), 'unsure');
  assert.equal(addressClass(built, { evidence: 'strong', check: 'accept_all' }), 'unsure');
  assert.equal(addressClass({ ...built, name: 'Mary-Jane Doe' }, { evidence: 'strong' }), 'unsure');
  assert.equal(addressClass({ ...built, email_origin: 'found' }, { bouncedBefore: true }), 'bounced');
  assert.equal(addressClass({ ...built, status: 'Bounced' }, { evidence: 'strong' }), 'bounced');
  assert.equal(addressClass({ ...built, email: '', email_origin: '' }, {}), '');
});

test('validateResults keeps format counts and sources, and a published address with its page', () => {
  const b = valid();
  b.pattern = { pattern: '{first}.{last}', evidence: 'team page', matched: 7, sample: 8, sources: ['https://co.com/team', 'javascript:x'], conflicts: 'RocketReach says {f}{last} 20%' };
  b.contacts[0].email = 'jane@stripe.com'; b.contacts[0].email_source = 'https://stripe.com/blog/jane';
  const r = validateResults(b);
  assert.deepEqual([r.pattern.matched, r.pattern.sample, r.pattern.sources, r.pattern.conflicts], [7, 8, 'https://co.com/team', 'RocketReach says {f}{last} 20%']);
  assert.equal(r.contacts[0].email_source, 'https://stripe.com/blog/jane');
});

test('validateResults drops a format that fits under 80% of the real addresses seen', () => {
  const weak = valid(); weak.pattern.matched = 4; weak.pattern.sample = 10;
  assert.equal(validateResults(weak).pattern, null);
  const edge = valid(); edge.pattern.matched = 8; edge.pattern.sample = 10;
  assert.deepEqual([edge, validateResults(edge)].map(x => x.pattern.matched), [8, 8]);
});

test('validateResults refuses a format without counts: research must send null', () => {
  const none = valid(); delete none.pattern.matched; delete none.pattern.sample;
  assert.throws(() => validateResults(none), /needs matched and sample/);
  const zero = valid(); zero.pattern.matched = 0; zero.pattern.sample = 0;
  assert.throws(() => validateResults(zero), /needs matched and sample/);
  const r = validateResults(valid());
  assert.deepEqual([r.pattern.matched, r.pattern.sample], [7, 8]);
  const bad = valid(); bad.pattern.matched = 9; bad.pattern.sample = 3;
  assert.throws(() => validateResults(bad), /matched.*sample/);
});

// ---------- people evidence and identity (Phase 2) ----------
test('validateResults keeps role type, rank, reason and employment evidence', () => {
  const b = valid();
  Object.assign(b.contacts[0], { role_type: 'program_lead', rank: 82, rank_why: 'Runs the FDE cohort (stated on the program page)', employment: 'confirmed', evidence_url: 'https://stripe.com/team', evidence_date: '2026-11' });
  const c = validateResults(b).contacts[0];
  assert.deepEqual([c.role_type, c.rank, c.rank_why, c.employment, c.evidence_url, c.evidence_date],
    ['program_lead', 82, 'Runs the FDE cohort (stated on the program page)', 'confirmed', 'https://stripe.com/team', '2026-11']);
  assert.ok(ROLE_TYPES.includes('technical_ally'));
});

test('validateResults: an old-style contact gets empty defaults; bad values are refused or dropped', () => {
  const c = validateResults(valid()).contacts[0];
  assert.deepEqual([c.role_type, c.rank, c.rank_why, c.employment, c.evidence_url, c.evidence_date], ['', null, '', '', '', '']);
  const unknown = valid(); unknown.contacts[0].role_type = 'wizard';
  assert.throws(() => validateResults(unknown), /role_type/);
  const noProof = valid(); noProof.contacts[0].employment = 'confirmed';
  assert.throws(() => validateResults(noProof), /evidence_url/);
  const odd = valid(); Object.assign(odd.contacts[0], { rank: 140, employment: 'probably', evidence_date: 'last week' });
  const o = validateResults(odd).contacts[0];
  assert.deepEqual([o.rank, o.employment, o.evidence_date], [null, '', '']);
});

test('personKeys: one LinkedIn profile whatever its casing or query; same name at two companies is two people', () => {
  const a = personKeys({ name: 'Jane Doe', employer: 'Acme', source: 'https://www.linkedin.com/in/JaneDoe/?trk=x' });
  const b = personKeys({ name: 'J. Doe', company: 'Other', linkedin_url: 'https://linkedin.com/in/janedoe' });
  assert.ok(a.includes('li:janedoe') && b.includes('li:janedoe'));
  const x = personKeys({ name: 'Sam Lee', employer: 'Acme', source: 'https://acme.com/team' });
  const y = personKeys({ name: 'Sam Lee', employer: 'Globex', source: 'https://globex.com/team' });
  assert.deepEqual([x, y], [['name:sam lee|acme'], ['name:sam lee|globex']]);
  assert.deepEqual(personKeys({ name: 'Ann', employer: 'Co', email: 'Ann@Co.com', source: 'https://co.com' }), ['email:ann@co.com']);
});

// ---------- Phase 4: personal first line ----------
const BODY = "Hi {first_name},\n\nCo's audit agents need clean data. I fixed silent failures in a Node API. Worth a look?\n\nBest regards,\nAkshay";

test('applyHook with no hook gives the template back byte for byte', () => {
  assert.equal(applyHook(BODY, ''), BODY);
  assert.equal(applyHook(BODY, null), BODY);
});

test('applyHook puts the hook in place of line one and keeps the rest', () => {
  assert.equal(applyHook(BODY, 'Your talk on eval pipelines at QCon stuck with me.'),
    "Hi {first_name},\n\nYour talk on eval pipelines at QCon stuck with me. I fixed silent failures in a Node API. Worth a look?\n\nBest regards,\nAkshay");
});

test('applyHook gives null when it cannot find line one', () => {
  assert.equal(applyHook('Hello there, no greeting line', 'A hook.'), null);
});

test('hookProblem: no em dash, must fit, under 75 words', () => {
  assert.equal(hookProblem(BODY, 'Your QCon talk on evals stuck with me.'), '');
  assert.match(hookProblem(BODY, 'Your talk — great.'), /em dash/);
  assert.match(hookProblem('No greeting here.', 'A hook.'), /line one/);
  assert.match(hookProblem(BODY, 'word '.repeat(70).trim() + '.'), /75 words/);
});

test('validateResults keeps a hook with its proof for rank 70 and up, and drops it below', () => {
  const b = valid();
  b.templates.recruiter_body = BODY;
  b.contacts[0] = { ...b.contacts[0], rank: 80, hook: 'Your QCon talk on evals stuck with me.', hook_url: 'https://qcon.com/talk' };
  b.contacts.push({ ...b.contacts[0], name: 'Low Rank', rank: 60 });
  const r = validateResults(b);
  assert.deepEqual([r.contacts[0].hook, r.contacts[0].hook_url], ['Your QCon talk on evals stuck with me.', 'https://qcon.com/talk']);
  assert.deepEqual([r.contacts[1].hook, r.contacts[1].hook_url], ['', '']);
});

test('validateResults rejects a hook without proof, with an em dash, or that makes the email too long', () => {
  const make = c => { const b = valid(); b.templates.recruiter_body = BODY; b.contacts[0] = { ...b.contacts[0], rank: 90, ...c }; return b; };
  assert.throws(() => validateResults(make({ hook: 'Saw your talk.' })), /hook_url/);
  assert.throws(() => validateResults(make({ hook: 'Saw your talk — nice.', hook_url: 'https://x.com/t' })), /em dash/);
  assert.throws(() => validateResults(make({ hook: 'word '.repeat(70).trim() + '.', hook_url: 'https://x.com/t' })), /75 words/);
});

test('applyHook does not stop line one at an abbreviation like "Inc. is"', () => {
  assert.equal(applyHook("Hi {first_name},\n\nAcme Inc. is moving audits to agents. I built one. Worth a look?", 'Saw your talk.'),
    "Hi {first_name},\n\nSaw your talk. I built one. Worth a look?");
});

// ---------- Phase 3: emerging opportunities ----------
import { readFileSync } from 'node:fs';
const fixture = () => JSON.parse(readFileSync(new URL('./fixtures/opportunity-cohort.json', import.meta.url)));

test('initiativeKey: the same initiative in different words is one key; different initiatives differ', () => {
  assert.equal(initiativeKey('Forward Deployed Engineer Program'), initiativeKey('forward-deployed engineering programme'));
  assert.equal(initiativeKey('The FDE Cohort'), initiativeKey('fde cohorts'));
  assert.notEqual(initiativeKey('Databricks FDE cohort'), initiativeKey('AI academy'));
});

test('validateOpportunity keeps the fixture facts in their buckets and an unknown intake stays empty', () => {
  const o = validateOpportunity(fixture());
  assert.equal(o.status, 'recurring_unknown');
  assert.equal(o.confirmed.length, 3);
  assert.equal(o.inferred.length, 2);
  assert.ok(o.unknown.includes('Next intake date'));
  assert.equal(o.next_intake, '');
  assert.equal(o.evidence[1].date, '2026-04-02');
  assert.equal(o.initiative_key, initiativeKey('Forward Deployed Engineer cohort'));
});

test('validateOpportunity: active needs an application link', () => {
  assert.throws(() => validateOpportunity({ ...fixture(), status: 'active' }), /apply_url/);
  assert.equal(validateOpportunity({ ...fixture(), status: 'active', apply_url: 'https://northwind.com/apply' }).status, 'active');
});

test('validateOpportunity: upcoming and a next intake need dated evidence', () => {
  const undated = { ...fixture(), evidence: [{ url: 'https://northwind.com/x', date: '', claim: 'c' }] };
  assert.throws(() => validateOpportunity({ ...undated, status: 'upcoming' }), /dated evidence/);
  assert.throws(() => validateOpportunity({ ...undated, next_intake: '2027-03' }), /dated evidence/);
  assert.throws(() => validateOpportunity({ ...fixture(), next_intake: 'spring' }), /next_intake/);
  assert.equal(validateOpportunity({ ...fixture(), status: 'upcoming', next_intake: '2027-03' }).next_intake, '2027-03');
});

test('validateOpportunity: funding alone can only be a signal', () => {
  assert.throws(() => validateOpportunity({ ...fixture(), category: 'funding', status: 'recurring_unknown' }), /signal/);
  assert.equal(validateOpportunity({ ...fixture(), category: 'funding', status: 'signal' }).status, 'signal');
});

test('validateOpportunity: historical cannot become active without a new evidence link', () => {
  const prev = validateOpportunity({ ...fixture(), status: 'historical' });
  const again = { ...fixture(), status: 'active', apply_url: 'https://northwind.com/apply' };
  assert.throws(() => validateOpportunity(again, prev), /new evidence/);
  const fresh = { ...again, evidence: [...again.evidence, { url: 'https://northwind.com/careers/fde-2027', date: '2026-12-01', claim: 'Applications open' }] };
  assert.equal(validateOpportunity(fresh, prev).status, 'active');
});

test('validateOpportunity: anything but insufficient needs evidence, and bad values fail', () => {
  assert.throws(() => validateOpportunity({ ...fixture(), evidence: [] }), /evidence/);
  assert.equal(validateOpportunity({ ...fixture(), status: 'insufficient', evidence: [] }).status, 'insufficient');
  assert.throws(() => validateOpportunity({ ...fixture(), status: 'hot' }), /status/);
  assert.throws(() => validateOpportunity({ ...fixture(), company: '' }), /company/);
  assert.throws(() => validateOpportunity({ ...fixture(), evidence: [{ url: 'javascript:x', date: '', claim: 'c' }] }), /url/);
});

test('no company-specific logic: the code never names a company from the examples', () => {
  for (const f of ['src/lib.js', 'src/worker.js', 'research/OPPORTUNITY.md'])
    assert.doesNotMatch(readFileSync(new URL('../' + f, import.meta.url), 'utf8'), /perficient|northwind/i, f);
});
