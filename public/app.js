// Outreach Lite dashboard. Hash routes: #/ (today), #/jobs, #/job/<id>, #/leads, #/opportunities, #/posts, #/review, #/stats, #/profile. #capture=<json> comes from the extension.
const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.flat().filter(k => k != null && k !== '' && k !== false)); return e; };
const STATUSES = ['New', 'Sent', 'Replied', 'Bounced', 'Closed'];
const ext = { target: '_blank', rel: 'noopener noreferrer' };
// One label per address (worked out by the server from the evidence). Weak and unsure ones are left out of Select all.
const ADDRESS = {
  published: ['published', 'Found on a public page'], hunter: ['Hunter', 'A real address Hunter found'], manual: ['typed', 'Typed by you'],
  strong: ['strong', 'Built from a format real addresses back up'], weak: ['weak', 'Built from a format with little proof: tick it yourself to send'],
  unsure: ['unsure', 'Built, but the name is hard to map or the company accepts all mail: tick it yourself to send'],
  bounced: ['bounced', 'This address bounced before, so it is never sent again'],
};
const RISKY = new Set(['weak', 'unsure']);
const ROLE_TYPE = { founder_exec: 'founder or exec', decision_maker: 'hiring decision-maker', program_lead: 'program lead', signal_owner: 'posted about hiring',
  recruiter: 'recruiter', eng_manager: 'engineering manager', technical_ally: 'technical ally', recent_hire: 'recent hire or participant' };
// What research says about this person: type and rank with its reason, and proof they work there now.
function personEvidence(c) {
  const tag = [ROLE_TYPE[c.role_type], c.rank != null && `rank ${c.rank}`].filter(Boolean).join(' · ');
  return [
    (tag || c.rank_why) && el('div', { className: 'muted' }, tag && el('b', {}, tag), tag && c.rank_why ? ': ' : '', c.rank_why),
    c.employment === 'confirmed' && el('div', { className: 'muted' }, 'Works there now', c.evidence_date ? ` (seen ${c.evidence_date}) ` : ' ',
      el('a', { href: c.evidence_url, ...ext }, 'proof ↗')),
    c.employment === 'uncertain' && el('div', { className: 'warn' }, 'Not sure they still work there'),
  ];
}
const when = s => new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z'); // SQLite times are UTC without a Z
const day = s => s ? when(s).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
const minsAgo = s => Math.max(0, Math.round((Date.now() - when(s)) / 60000));
const ago = m => m < 1 ? 'just now' : m < 90 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;

// What research is doing right now (the run posts a step as it goes), or why it failed.
function researchLine(j) {
  if (j.status === 'failed') return el('span', { className: 'clue bad' }, j.error || 'Research failed');
  if (j.status !== 'researching') return null;
  const quiet = minsAgo(j.progress_at || j.research_at || j.created_at);
  // A healthy run loads the job within a minute. One that ends at once (usually the Claude usage limit) never reports back.
  if ((!j.progress || j.progress.startsWith('Waiting')) && quiet >= 5)
    return el('span', { className: 'clue bad' }, `The research run never started (${quiet} min). Usually the Claude usage limit; open the job and click Retry research once it resets.`);
  const text = [j.progress || 'Researching', 'started ' + ago(minsAgo(j.research_at || j.created_at))];
  if (quiet >= 20) text.push(`no update for ${quiet} min, it may have stopped; open the job and click Retry research`);
  else if (j.progress_at) text.push('updated ' + ago(quiet));
  return el('span', { className: 'clue' + (quiet >= 20 ? ' stale' : '') }, text.join(' · '));
}

function notice(msg) {
  $('message').replaceChildren(msg, /Sign in/.test(msg) ? el('a', { href: '/auth/login' }, 'Sign in') : '');
}
$('message').onclick = e => { if (e.target.tagName !== 'A') $('message').replaceChildren(); };
async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(Error(d.error || r.statusText), { status: r.status });
  return d;
}
const sessionExpired = e => e.status === 401 && e.message === 'Sign in with Google';
function handle(e) {
  if (sessionExpired(e)) return signIn();
  notice(e.message);
}
const act = fn => async e => { try { await fn(e); } catch (err) { handle(err); } };
// Every navigation bumps `view`. Pages load asynchronously, so a page that finishes after the user moved on
// must not paint over the page they're on now.
let view = 0;
const paint = (v, ...nodes) => { if (v === view) $('app').replaceChildren(...nodes); };
const two = (...kids) => el('div', { className: 'two' }, kids);
const hunterLine = h => {
  if (!h.configured) return 'Add a Hunter key in Profile';
  if (h.error) return h.error;
  const reset = h.reset_date ? new Date(h.reset_date + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '?';
  return `of ${h.available} · ${h.email} · resets ${reset}`;
};
const actions = (...kids) => el('div', { className: 'actions' }, kids);

function signIn() {
  $('app').replaceChildren(el('section', { className: 'signin' }, el('h1', {}, 'Outreach Lite'),
    el('p', { className: 'muted' }, 'Sign in with the Google account you send from.'),
    actions(el('button', { onclick: () => { location.href = '/auth/login'; } }, 'Sign in with Google'))));
}

// ---------- all jobs: summary, follow-ups due, add a job, every job ----------
// Reload in 30 s while this view is open, holding off while hold() is true. A hidden tab waits until it is shown again,
// so a forgotten tab doesn't read the database all day (Cloudflare's free plan allows 5M rows read a day).
function refreshLater(v, reload, hold = () => false) {
  setTimeout(function again() {
    if (v !== view) return;
    if (document.hidden) return document.addEventListener('visibilitychange', again, { once: true });
    hold() ? setTimeout(again, 30000) : reload();
  }, 30000);
}

async function jobsView(v, synced) {
  const [ups, jobs, prof] = await Promise.all([api('/api/followups'), api('/api/jobs'), api('/api/profile')]);
  const setup = profileSetup(prof);

  const sum = k => jobs.reduce((n, j) => n + j[k], 0);
  const sent = sum('sent'), replied = sum('replied'), running = jobs.filter(j => j.status === 'researching').length;
  const stat = (n, label, sub, hot) => el('div', { className: 'stat' + (hot ? ' hot' : '') }, el('b', {}, String(n)), el('span', {}, label), sub ? el('small', {}, sub) : '');
  const stats = el('div', { className: 'stats' },
    stat(jobs.length, 'Jobs', running && `${running} researching`),
    stat(sent, 'People emailed'),
    stat(replied, 'Replies', sent && `${Math.round(100 * replied / sent)}% of emailed`),
    stat(ups.length, 'Follow-ups due', ups.length && 'below', ups.length > 0));
  const hunterTile = el('a', { className: 'stat', href: '#/profile', title: 'Hunter account (change it in Profile)' }, el('b', {}, '…'), el('span', {}, 'Hunter credits left'), el('small', {}, ' '));
  stats.append(hunterTile);

  let fu = '';
  if (ups.length) {
    const sendOne = async u => { await api(`/api/contacts/${u.id}/followup`, {}); u.box.remove(); };
    const all = ups.length > 1 && el('button', { className: 'secondary' }, 'Send all due');
    fu = el('section', {}, el('div', { className: 'section-head' }, el('h2', {}, `Follow-ups due (${ups.length})`), all));
    for (const u of ups) {
      const btn = el('button', { onclick: act(async () => { btn.disabled = true; await sendOne(u); notice('Follow-up sent to ' + u.name); }) }, 'Send');
      const stop = el('button', { className: 'link', title: 'They answered somewhere else, or you are done with them',
        onclick: act(async () => { await api(`/api/contacts/${u.id}/stop-followups`, {}); u.box.remove(); notice(`No more follow-ups to ${u.name}`); }) }, 'Stop follow-ups');
      u.box = el('div', { className: 'fu' },
        el('div', {}, el('strong', {}, u.name), el('span', { className: 'muted' }, ` · ${u.company}, ${u.title}`), el('br'),
          el('small', {}, `${u.email} · follow-up ${u.step} of 3 (${['', 'the bump', 'add value', 'the exit'][u.step]}) · due ${day(u.followup_at)}`),
          el('details', {}, el('summary', {}, 'Preview'), el('pre', {}, u.text))),
        el('div', { className: 'row-actions' }, stop, btn));
      fu.append(u.box);
    }
    if (all) all.onclick = act(async () => {
      all.disabled = true;
      let n = 0;
      for (const u of ups.filter(x => x.box.isConnected)) {
        try {
          // Gmail's per-minute limit: wait it out once, then try the same person again.
          await sendOne(u).catch(async e => {
            if (e.status !== 429) throw e;
            notice('Gmail asked to slow down; trying again in a minute…');
            await new Promise(r => setTimeout(r, 60000));
            return sendOne(u);
          });
          n++; notice(`Sent ${n}/${ups.length}`);
        } catch (e) { notice(`${u.name}: ${e.message}`); if (e.status === 401 || e.status === 429) break; }
      }
    });
  }

  // For job sites the extension can't read: paste the details here. Same save + research as a capture.
  const f = { title: el('input'), company: el('input'), location: el('input', { placeholder: 'City, ST or Remote' }), url: el('input', { type: 'url', placeholder: 'https://…' }), description: el('textarea', { rows: 8 }) };
  const addBtn = el('button', {}, 'Save and start research');
  addBtn.onclick = act(async () => {
    const v = Object.fromEntries(Object.entries(f).map(([k, e]) => [k, e.value.trim()]));
    if (!v.title || !v.company || !v.description) throw new Error('Title, company and job description are needed.');
    addBtn.disabled = true;
    const where = v.location ? `Job location: ${v.location}\n\n` : '';
    try {
      const job = { title: v.title, company: v.company, url: v.url, description: v.description, page_text: where + v.description };
      let r;
      try { r = await api('/api/jobs', job); } catch (e) {
        if (e.status !== 409 || !confirm(e.message)) throw e;
        r = await api('/api/jobs', { ...job, force: true });
      }
      location.hash = '#/job/' + r.id;
    } finally { addBtn.disabled = false; }
  });
  const form = el('div', { className: 'add', hidden: true },
    el('p', { className: 'muted note' }, 'For job sites the extension can\'t read. Paste the posting and research starts the same way.'),
    two(el('label', {}, 'Job title', f.title), el('label', {}, 'Company', f.company)),
    two(el('label', {}, 'Job location', f.location), el('label', {}, 'Job URL (optional)', f.url)),
    el('label', {}, 'Job description', f.description),
    actions(addBtn));
  const toggle = el('button', { className: 'secondary' }, '+ Add a job');
  toggle.onclick = () => { form.hidden = !form.hidden; toggle.textContent = form.hidden ? '+ Add a job' : 'Cancel'; if (!form.hidden) f.title.focus(); };

  const list = el('div', { className: 'jobs' });
  for (const j of jobs) {
    list.append(el('a', { className: 'job', href: '#/job/' + j.id },
      el('div', {}, el('strong', {}, j.company, j.fit != null ? el('span', { className: 'fit' + fitClass(j.fit) }, `fit ${j.fit}`) : ''), el('span', { className: 't' }, j.title), researchLine(j)),
      el('span', {}, el('span', { className: 'badge stage-' + j.stage.toLowerCase().replace(/ /g, '-') }, j.stage),
        j.queued ? el('small', { className: 'stage-note' }, `${j.queued} left`) : j.sent && j.ready_to_send ? el('small', { className: 'stage-note' }, `${j.ready_to_send} not sent`) : ''),
      el('span', { className: 'progress' }, el('progress', { max: j.contacts || 1, value: j.sent }), el('span', { className: 'n' }, `${j.sent}/${j.contacts} emailed`)),
      el('span', { className: 'n' + (j.replied ? ' on' : '') }, j.sent ? `${j.replied} replied` : ''),
      el('span', { className: 'n date' }, day(j.created_at))));
  }
  if (!jobs.length) list.append(el('div', { className: 'empty' }, el('strong', {}, 'No jobs yet'),
    'Open a job posting and click the Outreach Lite extension, or add one by hand.'));
  const js = el('section', {}, el('div', { className: 'section-head' }, el('h2', {}, 'All jobs'), toggle), form, list);

  // Under 10 Hunter credits, research finishes without addresses: say so above the list.
  const hunterBanner = el('p', { className: 'warn', hidden: true });
  paint(v, ...[setup, hunterBanner, stats, fu, js].filter(Boolean));
  api('/api/hunter').then(h => {
    const [b, , small] = hunterTile.children;
    if (h.configured && !h.error && h.remaining < 10) {
      hunterBanner.hidden = false;
      hunterBanner.textContent = `Hunter has ${h.remaining} credit${h.remaining === 1 ? '' : 's'} left${h.reset_date ? ` until ${h.reset_date}` : ''}. New research may find people but no email addresses.`;
    }
    b.textContent = h.configured && !h.error ? String(h.remaining) : '–';
    small.textContent = hunterLine(h);
    hunterTile.classList.toggle('low', !h.configured || !!h.error || h.remaining <= 5);
  }).catch(() => {});
  // Refresh every 30 s while research runs or emails are sending, but not while a job is being typed in.
  if (running || jobs.some(j => j.queued)) refreshLater(v, () => jobsView(v, true), () => !form.hidden);
  if (!synced) syncGmail(v, () => jobsView(v, true));
}

// Checking Gmail for replies and bounces takes a couple of seconds, so it runs after the page is up.
function syncGmail(v, again) {
  api('/api/sync', {}).then(s => {
    if (!s.changed || v !== view) return;
    notice(`${s.changed} contact(s) updated from Gmail`);
    return again();
  }).catch(e => {
    if (v !== view) return;
    if (sessionExpired(e)) signIn(); else notice('Gmail check skipped: ' + e.message);
  });
}

function profileSetup(prof) {
  const missing = [!prof.location && 'where you live', !prof.has_resume && 'your resume'].filter(Boolean);
  return missing.length && el('section', { className: 'focus' }, el('h2', {}, 'Finish your profile'),
    el('p', {}, `Add ${missing.join(' and ')}. Research uses it to pick people near the job and to write your emails.`),
    actions(el('button', { onclick: () => { location.hash = '#/profile'; } }, 'Open profile')));
}

// ---------- today: replies first, then a board of what needs Akshay, what's moving, what's waiting ----------
const NEXT = {
  'Approve format': j => [`Format found, ${j.contacts} people waiting`, 'Approve format'],
  'Ready to send': j => [`${j.ready_to_send} emails written`, 'Review and send'],
  'Research failed': j => [(j.error || 'Research failed').slice(0, 90), 'Retry research'],
  'No people found': () => ['Research found nobody to email', 'Open job'],
  'No sendable addresses': j => [`${j.contacts} people, no email address and no format`, 'Add addresses'],
};
async function todayView(v, synced) {
  const [ups, jobs, prof] = await Promise.all([api('/api/followups'), api('/api/jobs'), api('/api/profile')]);
  const needs = jobs.filter(j => NEEDS.includes(j.stage));
  const moving = jobs.filter(j => j.stage === 'Researching' || j.stage === 'Sending');
  const waiting = jobs.filter(j => j.stage === 'Emailed');
  const replied = jobs.filter(j => j.reply).sort((a, b) => b.reply.at.localeCompare(a.reply.at));
  const row = (j, state, act) => el('a', { className: 'b-row', href: '#/job/' + j.id }, el('b', {}, j.company), state, act && el('span', { className: 'act' }, act));
  const col = (title, cls, rows, total = rows.length, more) => el('div', { className: 'col ' + cls },
    el('h2', {}, title, el('span', { className: 'n' }, String(total))),
    rows.length ? rows : el('p', { className: 'none' }, 'None'),
    more && total > rows.length && el('a', { className: 'more', href: more }, `${total - rows.length} more`));

  const n = needs.length;
  const lede = [n ? `${n} ${n === 1 ? 'job needs' : 'jobs need'} you` : 'Nothing needs you right now', ups.length && `${ups.length} follow-up${ups.length === 1 ? ' is' : 's are'} due`].filter(Boolean).join(', and ') + '.';
  const head = el('div', { className: 'today-head' },
    el('h1', {}, new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })), el('p', { className: 'lede' }, lede));
  const recent = replied.filter(j => minsAgo(j.reply.at) < 14 * 1440).map(j => el('div', { className: 'reply-line' },
    el('span', {}, el('b', {}, `${j.company} replied. `), `${j.reply.name} (${j.reply.kind === 'recruiter' ? 'recruiter' : 'engineer'}) answered your ${j.title} email.`),
    j.reply.thread ? el('a', { className: 'btn', href: `https://mail.google.com/mail/u/0/#all/${j.reply.thread}`, ...ext }, 'Open the reply') : el('a', { className: 'btn', href: '#/job/' + j.id }, 'Open job')));

  const needRows = needs.map(j => { const [state, act] = NEXT[j.stage](j); return row(j, el('span', {}, state), act); });
  if (ups.length) needRows.push(el('a', { className: 'b-row', href: '#/jobs' }, el('b', {}, 'Follow-ups'), el('span', {}, `${ups.length} due, a short reply in the same thread`), el('span', { className: 'act' }, 'Send follow-ups')));
  const board = el('div', { className: 'board' },
    col('Needs you', 'col-need', needRows),
    col('In progress', '', moving.map(j => row(j, j.stage === 'Researching' ? researchLine(j) : el('span', {}, `${j.sent} of ${j.contacts} sent, ${j.queued} left`)))),
    col('Waiting', '', waiting.slice(0, 4).map(j => row(j, el('span', {}, `${j.sent} emailed, ${day(j.created_at)}`))), waiting.length, '#/jobs'),
    col('Replied', '', replied.map(j => row(j, el('span', {}, `${j.reply.name}, ${day(j.reply.at)}`)))));
  const empty = !jobs.length && el('section', { className: 'empty' }, el('strong', {}, 'No jobs yet'),
    'Open a job posting and click the Outreach Lite extension, or ', el('a', { href: '#/jobs' }, 'add one by hand'), '.');

  paint(v, ...[profileSetup(prof), head, ...recent, empty || board, peopleSection()].filter(Boolean));
  if (moving.length) refreshLater(v, () => todayView(v, true));
  if (!synced) syncGmail(v, () => todayView(v, true));
}

// Copy text to the clipboard; the button says Copied for 2 seconds.
function copyButton(text, label = 'Copy') {
  const b = el('button', { className: 'secondary' }, label);
  b.onclick = act(async () => { await navigator.clipboard.writeText(text); b.textContent = 'Copied'; setTimeout(() => { b.textContent = label; }, 2000); });
  return b;
}
// Status buttons for a people or posts row; the row redraws with its new status.
const statusButtons = (path, current, choices, redraw) => choices.filter(([s]) => s !== current).map(([s, label]) => {
  const b = el('button', { className: 'link' }, label);
  b.onclick = act(async () => { await api(`${path}/status`, { status: s }); redraw(s); navCounts(); });
  return b;
});
const KIND = { founder: 'Founder', recruiter: 'Recruiter', manager: 'Eng manager', engineer: 'Engineer' };
const ACTION = { connect_note: 'Connect with note', follow: 'Follow', engage: 'Comment first', email: 'Email' };

// An optional text box and a button that starts a run now. Enter in the box clicks the button.
function runBox(path, key, label, placeholder, done) {
  const input = el('input', { placeholder, maxLength: 300, ariaLabel: placeholder });
  const b = el('button', { className: 'secondary' }, label);
  b.onclick = act(async () => { b.disabled = true; try { await api(path, { [key]: input.value.trim() }); input.value = ''; notice(done); } finally { b.disabled = false; } });
  input.onkeydown = e => { if (e.key === 'Enter') b.click(); };
  return el('div', { className: 'run-box' }, input, b);
}

// One person card. Marking a status redraws the card, or calls onChange (the People page re-counts).
function personCard(p, onChange) {
  const li = el('div');
  const draw = () => {
    li.className = 'cand' + (p.status === 'new' ? '' : ' done');
    li.replaceChildren(
      el('div', { className: 'who' }, el('strong', {}, p.name), el('span', {}, `${p.role}, ${p.company}`),
        el('small', {}, [KIND[p.kind], p.location, ACTION[p.action], p.status === 'new' ? '' : p.status].filter(Boolean).join(' · '))),
      el('p', {}, p.reason),
      (p.signals || p.activity) && el('p', { className: 'meta' }, [p.signals, p.activity && 'Activity: ' + p.activity].filter(Boolean).join(' · ')),
      el('blockquote', {}, p.note),
      el('div', { className: 'row-actions' }, copyButton(p.note, 'Copy note'), el('a', { href: p.linkedin_url, target: '_blank', ...ext }, 'Open profile'),
        p.job_id ? el('a', { href: '#/job/' + p.job_id }, 'Emails →')
          : el('button', { className: 'link', title: 'Research this company and draft emails, like a lead', onclick: act(async () => { p.job_id = (await api(`/api/people/${p.id}/email`, {})).job_id; draw(); }) }, 'Email this company'),
        ...statusButtons('/api/people/' + p.id, p.status, [['sent', 'Sent'], ['accepted', 'Accepted'], ['skipped', 'Skip'], ['new', 'Undo']], st => { p.status = st; onChange ? onChange() : draw(); })));
  };
  draw();
  return li;
}

// Today: the new people to send, with Find people now above them and a link to everyone.
function peopleSection() {
  const box = el('section', { className: 'people' });
  api('/api/people').then(people => {
    const open = people.filter(p => p.status === 'new');
    const run = runBox('/api/people/run', 'focus', 'Find people now', 'Optional focus, e.g. Utah founders or recruiters at AI infra startups',
      'People search started. New people show up here in about 10 minutes.');
    const all = people.length > open.length && el('a', { href: '#/people', className: 'more' }, `See all ${people.length} people`);
    box.append(el('h2', {}, 'People to connect', el('small', {}, `  ${open.length} new`)), run);
    if (!open.length) return box.append(el('p', { className: 'muted' }, 'The daily run adds people every morning at 3:00 Mountain (4:00 in summer).'), all || '');
    box.append(el('div', { className: 'rows' }, open.slice(0, 30).map(p => personCard(p))), all || '');
  }).catch(() => {});
  return box;
}

// People page: how many requests turned into connections, and search across everyone.
async function peopleView(v) {
  const people = await api('/api/people');
  let tab = 'all';
  const search = el('input', { type: 'search', placeholder: 'Search name, company, role, location', ariaLabel: 'Search people' });
  const nums = el('div'), tabs = el('div', { className: 'tabs' }), list = el('div', { className: 'rows' });
  const TABS = { all: 'All', new: 'New', sent: 'Waiting', accepted: 'Accepted', skipped: 'Skipped' };
  const render = () => {
    const sentish = people.filter(p => p.status === 'sent' || p.status === 'accepted');
    const acc = people.filter(p => p.status === 'accepted').length;
    const byKind = Object.keys(KIND).map(k => {
      const s = sentish.filter(p => p.kind === k);
      return s.length && `${KIND[k]}s ${s.filter(p => p.status === 'accepted').length}/${s.length}`;
    }).filter(Boolean);
    nums.replaceChildren(el('div', { className: 'stats four' },
      tile(sentish.length, 'Requests sent', 'marked Sent or Accepted'),
      tile(acc, 'Accepted', 'now connected', acc ? 'hot' : ''),
      tile(pct(acc, sentish.length), 'Acceptance rate', 'accepted ÷ sent'),
      tile(sentish.length - acc, 'Waiting', 'sent, not accepted yet')),
      byKind.length ? el('p', { className: 'muted by-kind' }, 'Accepted by kind: ' + byKind.join(' · ')) : '');
    const count = k => k === 'all' ? people.length : people.filter(p => p.status === k).length;
    tabs.replaceChildren(...Object.entries(TABS).map(([k, label]) =>
      el('button', { className: 'tab' + (k === tab ? ' on' : ''), onclick: () => { tab = k; render(); } }, `${label} (${count(k)})`)));
    const q = search.value.trim().toLowerCase();
    const shown = people.filter(p => (tab === 'all' || p.status === tab) &&
      (!q || [p.name, p.company, p.role, p.location, p.reason].join(' ').toLowerCase().includes(q)));
    list.replaceChildren(...shown.slice(0, 100).map(p => personCard(p, render)),
      shown.length > 100 ? el('p', { className: 'muted empty' }, `Showing 100 of ${shown.length}. Search to narrow it down.`) : '',
      shown.length ? '' : el('p', { className: 'muted empty' }, people.length ? 'No one matches.' : 'No people yet. The daily run adds them every morning at 3:00 Mountain (4:00 in summer).'));
  };
  search.oninput = render;
  render();
  paint(v, el('div', { className: 'page-head' }, el('div', {}, el('h1', {}, 'People'),
    el('p', { className: 'muted' }, 'Mark Sent when you send a request and Accepted when they accept. LinkedIn does not tell the app.'))),
    nums, search, tabs, list);
}

// Posts page: this week's drafts from the Sunday run, ready to paste.
async function postsView(v) {
  const posts = await api('/api/posts');
  const head = el('div', { className: 'page-head' }, el('div', {}, el('h1', {}, 'Posts'),
    el('p', { className: 'muted' }, 'Two drafts from your recent GitHub work every Sunday at 3:00 Mountain (4:00 in summer), or write more now. Edit before posting.')));
  const run = runBox('/api/posts/run', 'topic', 'Write posts now', 'Optional topic, e.g. my IntervalAgent project',
    'Writing 2 drafts. They show up here in about 10 minutes, next to this week\'s.');
  const list = el('div', { className: 'rows' });
  if (!posts.length) list.append(el('p', { className: 'muted empty' }, 'Drafts arrive on Sunday morning, or click Write posts now.'));
  const draw = (p, li) => {
    li.className = 'post' + (p.status === 'draft' ? '' : ' done');
    const field = (k, t) => t && el('p', {}, el('b', {}, k + ': '), t);
    li.replaceChildren(
      el('h3', {}, p.idea, el('small', {}, `  week of ${p.week}${p.status === 'draft' ? '' : ', ' + p.status}`)),
      field('Why', p.why), field('Evidence', p.evidence), field('Audience', p.audience),
      p.draft ? el('pre', { className: 'draft' }, p.draft) : el('p', { className: 'ask' }, el('b', {}, 'Needs your input: '), p.question),
      field('Media', p.media), field('Hashtags', p.hashtags), field('Mentions', p.mentions),
      el('div', { className: 'row-actions' }, p.draft && copyButton(p.draft + (p.hashtags ? '\n\n' + p.hashtags.split(', ').join(' ') : ''), 'Copy draft'),
        ...statusButtons('/api/posts/' + p.id, p.status, [['posted', 'Posted'], ['skipped', 'Skip'], ['draft', 'Undo']], s => draw({ ...p, status: s }, li))));
  };
  for (const p of posts) { const li = el('div'); draw(p, li); list.append(li); }
  paint(v, head, run, list);
}

const fitClass = n => n >= 70 ? ' good' : n >= 50 ? ' ok' : '';

// Startup leads page: one row per company, details folded away. Make job stays on this page.
async function leadsView(v) {
  const leads = await api('/api/leads');
  const run = el('button', { className: 'secondary' }, 'Find leads now');
  run.onclick = act(async () => { run.disabled = true; try { await api('/api/leads/run', {}); notice('Lead search started. New leads show up here in about 10 minutes.'); } finally { run.disabled = false; } });
  const head = el('div', { className: 'page-head' },
    el('div', {}, el('h1', {}, 'Startup leads'), el('p', { className: 'muted' }, 'Software and AI roles posted in the last 7 days, no reposts. Newest first, and within each day leads not emailed yet come first.')), run);
  const list = el('div', { className: 'rows' });
  if (!leads.length) list.append(el('p', { className: 'muted empty' }, 'No fresh leads right now. Click Find leads now, or check back tomorrow morning.'));
  const dayLabel = iso => {
    const d = new Date(iso), days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) / 864e5);
    return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  };
  // The server sorts by UTC day; re-sort by your local day so evening leads land in the right group.
  const localDay = iso => new Date(iso).setHours(0, 0, 0, 0);
  leads.sort((a, b) => localDay(b.created_at) - localDay(a.created_at) || (a.sent > 0) - (b.sent > 0) || b.fit - a.fit);
  let lastDay = '';
  for (const l of leads) {
    const day = dayLabel(l.created_at);
    if (day !== lastDay) { list.append(el('div', { className: 'day-head' }, day)); lastDay = day; }
    const role = l.roles[0] || {};
    const status = el('div', { className: 'row-actions' });
    const showJob = id => status.replaceChildren(el('a', { href: '#/job/' + id }, 'Open job →'));
    if (l.job_id) showJob(l.job_id);
    else {
      const make = el('button', {}, 'Make job');
      make.onclick = act(async () => {
        make.disabled = true; make.textContent = 'Starting…';
        const r = await api(`/api/leads/${l.id}/job`, {});
        showJob(r.id);
        notice(`${l.company} added to Jobs. Research is finding people (about 2 minutes).`);
      });
      const dismiss = el('button', { className: 'link', title: 'Hide this lead' }, 'Dismiss');
      dismiss.onclick = act(async () => { await api(`/api/leads/${l.id}/dismiss`, {}); row.remove(); });
      status.append(make, dismiss);
    }
    const years = r => r.years && /\d/.test(r.years) ? ` · ${r.years} yrs` : '';
    const roleLine = r => el('span', {}, r.url ? el('a', { href: r.url, ...ext }, r.title) : r.title, years(r), r.posted_at ? ` · ${ago(minsAgo(r.posted_at))}` : '', r.verified ? '' : ' · unconfirmed');
    const row = el('div', { className: 'row' },
      el('span', { className: 'fit-num' + fitClass(l.fit), title: 'Fit with your resume' }, String(l.fit)),
      el('div', { className: 'row-main' },
        el('div', {}, el('strong', {}, l.company), el('span', { className: 'muted' }, ' · ' + l.location),
          l.sent ? el('span', { className: 'tag-sent' }, `Emailed ${l.sent}`) : ''),
        el('div', { className: 'row-sub' }, roleLine(role), l.roles.length > 1 ? el('span', { className: 'muted' }, ` +${l.roles.length - 1} more`) : ''),
        el('details', {}, el('summary', {}, 'Why and fit'),
          el('p', {}, l.why, l.source_url ? ' ' : '', l.source_url ? el('a', { href: l.source_url, ...ext }, 'source') : ''),
          el('p', { className: 'muted' }, l.fit_notes),
          l.roles.length > 1 ? el('ul', { className: 'roles' }, l.roles.slice(1).map(r => el('li', {}, roleLine(r)))) : '')),
      status);
    list.append(row);
  }
  paint(v, head, el('section', { className: 'flat' }, list));
}

// Emerging opportunities: openings without a posting yet. Grouped by what the evidence shows; nothing is emailed in bulk.
const OPP_STATUS = { active: 'Open now', upcoming: 'Recruiting soon', recurring_unknown: 'Runs again, date unknown', signal: 'Hiring signal',
  historical: 'Past only', insufficient: 'Not enough evidence', closed: 'Ended' };
const OPP_STATE = { interesting: 'Interesting', contacted: 'Contacted', monitoring: 'Monitoring', applied: 'Applied', dismissed: 'Dismiss' };
async function opportunitiesView(v) {
  const opps = await api('/api/opportunities');
  const f = { company: el('input', { placeholder: 'Company or website' }), urls: el('input', { placeholder: 'Links: announcement, profile, post (optional)' }),
    note: el('textarea', { rows: 3, placeholder: 'What you heard, or what to find out. It is checked, not trusted.' }) };
  const go = el('button', {}, 'Investigate');
  go.onclick = act(async () => {
    go.disabled = true;
    try {
      await api('/api/opportunities', Object.fromEntries(Object.entries(f).map(([k, e]) => [k, e.value.trim()])));
      notice('Investigation started. Findings show up here in about 10 minutes.');
      await opportunitiesView(v);
    } finally { go.disabled = false; }
  });
  const form = el('div', { className: 'add', hidden: true }, two(el('label', {}, 'Company', f.company), el('label', {}, 'Links', f.urls)), el('label', {}, 'Note', f.note), actions(go));
  const toggle = el('button', { className: 'secondary' }, 'Investigate something');
  toggle.onclick = () => { form.hidden = !form.hidden; toggle.textContent = form.hidden ? 'Investigate something' : 'Cancel'; if (!form.hidden) f.company.focus(); };
  const head = el('div', { className: 'page-head' }, el('div', {}, el('h1', {}, 'Opportunities'),
    el('p', { className: 'muted' }, 'Programs, cohorts and new teams with no job posting yet. Kept until you dismiss them, and rechecked a few at a time by the morning run.')), toggle);

  const list = el('div', { className: 'rows' });
  if (!opps.length) list.append(el('p', { className: 'muted empty' }, 'Nothing yet. Investigate something you heard about, or wait for the morning run.'));
  const group = o => o.run === 'investigating' ? 'Being investigated' : o.run === 'failed' ? 'Investigation failed' : o.state === 'dismissed' ? 'Dismissed' : OPP_STATUS[o.status] || 'Other';
  const order = ['Being investigated', 'Investigation failed', ...Object.values(OPP_STATUS), 'Dismissed'];
  opps.sort((a, b) => order.indexOf(group(a)) - order.indexOf(group(b)) || (b.fit ?? -1) - (a.fit ?? -1));
  let last = '';
  for (const o of opps) {
    if (group(o) !== last) { last = group(o); list.append(el('div', { className: 'day-head' }, last)); }
    list.append(oppRow(o, () => opportunitiesView(v)));
  }
  paint(v, head, form, el('section', { className: 'flat' }, list));
}
function oppRow(o, reload) {
  const bucket = (title, items) => items.length ? el('div', {}, el('b', {}, title), el('ul', {}, items.map(s => el('li', {}, s)))) : '';
  const states = el('div', { className: 'row-actions' }, Object.entries(OPP_STATE).map(([s, label]) => o.state === s
    ? el('span', { className: 'badge plain' }, label === 'Dismiss' ? 'Dismissed' : label)
    : el('button', { className: 'link quiet', onclick: act(async () => { await api(`/api/opportunities/${o.id}/state`, { state: s }); await reload(); }) }, label)));
  const sub = o.run === 'investigating' ? el('span', {}, o.request, o.session_url ? [' · ', el('a', { href: o.session_url, ...ext }, 'watch ↗')] : '')
    : o.run === 'failed' ? el('span', { className: 'warn' }, o.error || 'Investigation failed')
    : el('span', {}, o.roles.join(', ') || o.category, o.next_intake ? ` · next intake ${o.next_intake}` : '', o.last_checked ? ` · checked ${day(o.last_checked)}` : '');
  return el('div', { className: 'row' },
    el('span', { className: 'fit-num' + (o.fit != null ? fitClass(o.fit) : ''), title: 'Fit with your resume' }, o.fit != null ? String(o.fit) : '–'),
    el('div', { className: 'row-main' },
      el('div', {}, el('strong', {}, o.company || 'New request'), o.initiative ? el('span', { className: 'muted' }, ' · ' + o.initiative) : ''),
      el('div', { className: 'row-sub' }, sub),
      o.run !== 'investigating' && o.initiative ? el('details', {}, el('summary', {}, 'Evidence and next step'),
        o.summary && el('p', {}, o.summary),
        bucket('Confirmed', o.confirmed), bucket('Likely', o.inferred), bucket('Not known', o.unknown),
        o.evidence.length ? el('div', {}, el('b', {}, 'Sources'), el('ul', {}, o.evidence.map(e => el('li', {}, el('a', { href: e.url, ...ext }, e.claim || e.url), e.date ? ` (${e.date})` : '')))) : '',
        o.apply_url && el('p', {}, el('a', { href: o.apply_url, ...ext }, 'Application page ↗')),
        o.fit_notes && el('p', { className: 'muted' }, o.fit_notes),
        o.eligibility && el('p', { className: 'muted' }, 'Eligibility: ' + o.eligibility),
        o.next_action && el('p', {}, el('b', {}, 'Next: '), o.next_action),
        o.request && el('p', { className: 'muted' }, 'You asked: ' + o.request)) : '',
      o.run !== 'investigating' ? states : ''),
    o.job_id ? el('a', { href: '#/job/' + o.job_id }, 'People and drafts →')
      : o.run !== 'investigating' && o.company ? el('button', { className: 'link', onclick: act(async () => { await api(`/api/opportunities/${o.id}/email`, {}); await reload(); }) }, 'Email this company') : '');
}

// Review page
async function reviewView(v) {
  const [tips, review] = await Promise.all([api('/api/suggestions'), api('/api/review')]);
  paint(v, reviewSection(tips, review, () => reviewView(v)));
}

// How sending is going: rates up top, sends per day, then the same numbers split a few ways.
const tile = (value, label, note, cls = '') => el('div', { className: 'stat ' + cls }, el('b', {}, value), el('span', {}, label), el('small', {}, note));
const pct = (n, d) => !d ? '–' : n && n / d < 0.01 ? '<1%' : Math.round(100 * n / d) + '%';
async function statsView(v) {
  const s = await api('/api/stats'), t = s.totals;
  const bad = t.sent && t.bounced / t.sent >= 0.05;
  const head = el('div', { className: 'page-head' }, el('div', {}, el('h1', {}, 'Stats'),
    el('p', { className: 'muted' }, 'Every email sent so far. Bounces and replies are picked up from your inbox within a few minutes.')));
  const headline = el('div', { className: 'stats one' }, tile(t.unique_people ? String(t.per_100) : '–', 'Good outcomes per 100 people emailed',
    `${t.good_outcomes} interviews, meetings, positive replies or referrals from ${t.unique_people} people. Mark replies on each job to count them.`, t.good_outcomes ? 'hot' : ''));
  const tiles = el('div', { className: 'stats six' },
    tile(t.sent, 'Emailed', `${t.unique_people} people · ${t.queued} waiting to send`),
    tile(pct(t.bounced, t.sent), 'Bounced', `${t.bounced} addresses${bad ? ' · keep under 5%' : ''}`, bad ? 'low' : ''),
    tile(pct(t.replied, t.sent), 'Replied', `${t.replied} ${t.replied === 1 ? 'person' : 'people'}`, t.replied ? 'hot' : ''),
    tile(t.followed_up, 'Follow-ups sent', `${pct(t.followed_up, t.sent)} of emailed`),
    tile(pct(t.linkedin_accepted, t.linkedin_sent), 'LinkedIn accepted', `${t.linkedin_accepted} of ${t.linkedin_sent} requests`),
    tile(pct(t.sent - t.bounced, t.sent), 'Delivered', `${t.sent - t.bounced} addresses`));
  const LABELS = { found: 'Found (Hunter or web)', pattern: 'Built from the format', manual: 'Typed by you', recruiter: 'Recruiters', engineer: 'Engineers' };
  const row = (name, r) => el('tr', {}, el('td', {}, name), el('td', {}, r.sent), el('td', {}, r.bounced),
    el('td', { className: r.sent && r.bounced / r.sent >= 0.1 ? 'bad' : '' }, pct(r.bounced, r.sent)), el('td', {}, r.replied), el('td', {}, pct(r.replied, r.sent)));
  const table = (first, groups) => el('table', { className: 'data' },
    el('thead', {}, el('tr', {}, [first, 'Emailed', 'Bounced', 'Bounce rate', 'Replied', 'Reply rate'].map(h => el('th', {}, h)))),
    groups.map(([title, rows]) => el('tbody', {}, title ? el('tr', { className: 'group' }, el('th', { colSpan: 6 }, title)) : null, rows)));
  const split = el('section', {}, el('h2', {}, 'Where it works'), table('', [
    ['Where the address came from', s.by_origin.map(r => row(LABELS[r.key] || r.key || 'Unknown', r))],
    ['Who you emailed', s.by_kind.map(r => row(LABELS[r.key] || r.key, r))],
    ['Where the job came from', s.by_source.map(r => row(r.key, r))]]));
  const companies = el('section', {}, el('h2', {}, 'By company'), s.companies.length
    ? table('Company', [['', s.companies.map(r => row(el('a', { href: '#/job/' + r.job_id }, r.company || 'Job ' + r.job_id), r))]])
    : el('p', { className: 'muted' }, 'Nothing sent yet.'));
  const small = (title, rows, cols, empty) => el('section', {}, el('h2', {}, title), rows.length
    ? el('table', { className: 'data' }, el('thead', {}, el('tr', {}, cols.map(([h]) => el('th', {}, h)))),
      el('tbody', {}, rows.map(r => el('tr', {}, cols.map(([, f]) => el('td', {}, f(r)))))))
    : el('p', { className: 'muted' }, empty));
  const formats = el('section', {}, el('h2', {}, 'Built addresses by format'), s.by_format.length
    ? table('Format', [['', s.by_format.map(r => row(r.key, r))]]) : el('p', { className: 'muted' }, 'No built addresses sent yet.'));
  const learn = el('div', { className: 'two-col' },
    small('Replies by what they said', s.reply_types, [['Reply', r => REPLY_TYPE[r.key] || r.key], ['People', r => r.n]], 'No replies marked yet.'),
    small('Routine runs, last 30 days', s.runs, [['Run', r => RUN_KIND[r.kind] || r.kind], ['Started', r => r.started], ['Failed', r => r.failed || 0]], 'No runs logged yet.'),
    small('Opportunities', s.opportunities, [['Your state', r => r.key], ['How many', r => r.n], ['With people', r => r.with_people]], 'No opportunities yet.'));
  paint(v, head, headline, tiles, dailyChart(s.daily), split, formats, learn, companies);
}

// Sends per day for the last 30 days: delivered and bounced stacked, hover a bar for the numbers.
function dailyChart(rows) {
  const sec = el('section', {}, el('div', { className: 'section-head' }, el('h2', {}, 'Sent per day'),
    el('div', { className: 'legend' }, el('span', { className: 'key delivered' }, 'Delivered'), el('span', { className: 'key bounced' }, 'Bounced'))));
  if (!rows.length) return sec.append(el('p', { className: 'muted' }, 'Nothing sent in the last 30 days.')), sec;
  const by = new Map(rows.map(r => [r.day, r])), days = [];
  for (let d = new Date(rows[0].day + 'T00:00:00Z'); d <= new Date(rows.at(-1).day + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) {
    const k = d.toISOString().slice(0, 10); days.push(by.get(k) || { day: k, sent: 0, bounced: 0, replied: 0 });
  }
  const max = Math.max(...days.map(d => d.sent)), W = 720, H = 180, top = 12, base = H - 22, slot = W / days.length, bw = Math.min(28, slot * 0.6);
  const y = n => (base - top) * n / max, ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('class', 'chart'); svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Emails sent per day, split into delivered and bounced. The tables below have the totals.');
  const add = (tag, attrs, text) => { const e = document.createElementNS(ns, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text != null) e.textContent = text; svg.append(e); return e; };
  add('line', { x1: 0, x2: W, y1: base, y2: base, class: 'axis' });
  add('text', { x: 0, y: top - 2, class: 'tick' }, `${max} a day`);
  const label = s => new Date(s + 'T12:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  days.forEach((d, i) => {
    const x = i * slot + (slot - bw) / 2, ok = d.sent - d.bounced, g = document.createElementNS(ns, 'g');
    const tip = document.createElementNS(ns, 'title');
    tip.textContent = `${label(d.day)}: ${d.sent} sent, ${d.bounced} bounced, ${d.replied} replied`;
    g.append(tip);
    const rect = (h, y0, cls) => { const r = document.createElementNS(ns, 'rect'); for (const [k, v] of Object.entries({ x, y: y0, width: bw, height: Math.max(0, h), rx: 3, class: cls })) r.setAttribute(k, v); g.append(r); };
    const hb = y(d.bounced), ho = y(ok);
    rect(base - top, top, 'hit');
    if (ok) rect(ho, base - ho, 'delivered');
    if (d.bounced) rect(Math.max(0, hb - 2), base - ho - hb, 'bounced');
    svg.append(g);
    if (i === 0 || i === days.length - 1 || days.length <= 10) add('text', { x: x + bw / 2, y: H - 6, class: 'tick', 'text-anchor': 'middle' }, label(d.day));
  });
  sec.append(svg);
  return sec;
}

// Claude's daily review: suggestions with the evidence. Nothing changes until Apply.
function reviewSection(tips, review, refresh) {
  const ACTION = { stop_queue: 'Stop that queue', resume_domain: 'Resume sending', rerun_research: 'Re-run research' };
  const when = review.review_at ? `Last review ${day(review.review_at)}, ${new Date(review.review_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : 'Runs every morning at 8:00 Mountain (9:00 in summer)';
  const now = el('button', { className: 'secondary' }, 'Review now');
  now.onclick = act(async () => {
    now.disabled = true;
    try { await api('/api/review', {}); notice('Review started. Suggestions appear here in a few minutes.'); } finally { now.disabled = false; }
  });
  const sec = el('section', {}, el('div', { className: 'section-head' }, el('h2', {}, 'Today\'s review'),
    el('div', { className: 'actions' }, el('small', {}, when, review.review_url ? ' · ' : '', review.review_url ? el('a', { href: review.review_url, ...ext }, 'run ↗') : ''), now)));
  if (review.review_summary) sec.append(el('p', { className: 'summary' }, review.review_summary));
  if (review.fixes_pr_url) sec.append(el('p', { className: 'muted' }, 'Fixes noted this week go into one pull request; on Sunday Claude makes the changes there for you to merge. ',
    el('a', { href: review.fixes_pr_url, ...ext }, "Open this week's PR ↗")));
  if (!tips.length) sec.append(el('p', { className: 'muted' }, 'No suggestions right now. Claude checks your sends, bounces and replies every morning and posts fixes here.'));
  for (const s of tips) {
    if (s.status === 'done') {
      sec.append(el('div', { className: 'tip done' }, el('div', {}, el('strong', {}, 'Done: ', s.title), el('p', { className: 'muted' }, s.detail)),
        s.action?.job_id ? el('a', { href: '#/job/' + s.action.job_id }, 'Open job to re-queue') : null));
      continue;
    }
    const apply = s.action && el('button', {}, ACTION[s.action.type] || 'Apply');
    if (apply) apply.onclick = act(async () => { apply.disabled = true; await api(`/api/suggestions/${s.id}/apply`, {}); notice('Done: ' + s.title); await refresh(); });
    const dismiss = el('button', { className: 'link', onclick: act(async () => { await api(`/api/suggestions/${s.id}/dismiss`, {}); await refresh(); }) }, 'Dismiss');
    sec.append(el('div', { className: 'tip' }, el('div', {}, el('strong', {}, s.title), el('p', { className: 'muted' }, s.detail)), actions(apply, dismiss)));
  }
  return sec;
}

// ---------- one job: progress, format approval, emails, people, send ----------
async function jobView(id, v) {
  const { job, pattern, contacts, queue, tick_error } = await api('/api/jobs/' + id);
  if (v !== view) return;
  document.title = `${job.company} · Outreach Lite`;
  const reload = () => jobView(id, v).catch(handle);
  const approved = !!pattern?.approved_at;
  const emailed = contacts.filter(c => c.status !== 'New' && c.status !== 'Queued').length;
  const queued = contacts.filter(c => c.status === 'Queued').length;
  let stage = 4;
  if (job.status !== 'ready') stage = 0;
  else if (!approved) stage = 1;
  else if (!emailed) stage = 2;
  else if (emailed < contacts.length) stage = 3;
  const stepClass = i => {
    if (i < stage) return 'done';
    if (i > stage) return '';
    return job.status === 'failed' ? 'bad' : 'now';
  };
  const sections = [];

  const head = el('section', {},
    el('div', { className: 'job-head' },
      el('div', {}, el('a', { className: 'back', href: '#/jobs' }, '← All jobs'), el('h1', {}, job.company),
        el('div', { className: 'meta' }, el('span', {}, job.title), el('span', { className: 'badge ' + job.status }, job.status),
          job.url && el('a', { href: job.url, ...ext }, 'Job posting ↗'),
          job.session_url && el('a', { href: job.session_url, ...ext }, 'Research run ↗'))),
      actions(el('button', { className: 'secondary', onclick: reload }, 'Refresh'),
        el('button', { className: 'secondary', onclick: act(async () => { await api(`/api/jobs/${id}/retry`, {}); notice('Research restarted'); await reload(); }) }, 'Retry research'),
        el('button', { className: 'link danger', onclick: act(async () => {
          if (!confirm(`Delete ${job.company}? This removes the job, its ${contacts.length} people and their emails.` +
            (emailed ? ` ${emailed} sent emails will drop out of Stats.` : '') + ' This cannot be undone.')) return;
          await api(`/api/jobs/${id}/delete`, {}); location.hash = '#/jobs'; notice(`${job.company} deleted`);
        }) }, 'Delete job'))),
    el('ol', { className: 'steps' }, ['Research', 'Approve email format', 'Review emails', 'Send'].map((s, i) => el('li', { className: stepClass(i) }, s))));
  if (job.status === 'researching') head.append(el('p', { className: 'note' }, researchLine(job)));
  if (job.error) head.append(el('p', { className: 'error note' }, job.error));
  if (job.fit != null) head.append(el('p', { className: 'note' }, el('span', { className: 'fit' + fitClass(job.fit) }, `fit ${job.fit}`), ' ', job.fit_notes));
  if (job.hunter === 'later' && job.status === 'ready') {
    const get = el('button', {}, 'Get email format (1 Hunter credit)');
    get.onclick = act(async () => { get.disabled = true; const r = await api(`/api/jobs/${id}/hunter`, {}); notice(`Hunter: format ${r.pattern || 'not found'}, ${r.found} real address(es) added`); await reload(); });
    head.append(el('div', { className: 'note' }, el('span', { className: 'muted' }, 'Made from a startup lead, so Hunter has not been used yet. '), get));
  }
  sections.push(head);

  if (job.domain) {
    const dom = el('input', { value: job.domain }), pat = el('input', { value: pattern?.pattern || '', placeholder: '{first}.{last}' });
    const form = el('div', { hidden: approved },
      two(el('label', {}, 'Domain', dom), el('label', {}, 'Format', pat)),
      pattern?.flag && el('p', { className: 'error note' }, `Taken off: ${pattern.flag}. Check the format before accepting it again.`),
      el('p', { className: 'muted note' }, pattern?.evidence ? 'Evidence: ' + pattern.evidence : 'No evidence found. Paste the format if you know it.',
        pattern?.sample ? ` (${pattern.matched} of ${pattern.sample} real addresses match).` : '',
        pattern?.conflicts ? el('span', { className: 'warn' }, ' Conflicts: ' + pattern.conflicts) : '',
        pattern?.check_result && pattern.check_pattern === pattern.pattern ? ` Hunter check: ${pattern.check_email} is ${pattern.check_result.replace('_', ' ')}.` : '', el('br'),
        `Tokens: {first} {last} {f} {l}. Example: {first}.{last} → jane.doe@${job.domain}`),
      actions(el('button', {
        onclick: act(async () => {
          const body = { job_id: id, domain: dom.value, pattern: pat.value };
          try { await api('/api/patterns', body); } catch (e) {
            if (e.status !== 409 || !confirm(e.message)) throw e; // weak format: Hunter's real addresses mostly disagree
            await api('/api/patterns', { ...body, force: true });
          }
          notice('Format approved, addresses filled in (one checked with Hunter for half a credit, unless already checked)');
          await reload();
        }),
      }, approved ? 'Update format' : 'Accept format')));
    const sec = el('section', { className: approved ? '' : 'focus' });
    if (approved) {
      const edit = el('button', { className: 'link', onclick: () => { form.hidden = !form.hidden; } }, 'Edit');
      sec.append(el('div', { className: 'inline-format' }, el('h2', {}, 'Email format'), el('code', {}, `${pattern.pattern}@${job.domain}`),
        el('span', { className: 'badge ready' }, 'approved'), edit));
    } else {
      const waiting = contacts.filter(c => c.preview).length;
      sec.append(el('h2', {}, 'Approve the email format'), el('p', { className: 'muted note' }, pattern?.pattern
        ? `Research found this format. Accept it and ${waiting} people get an address (shown greyed out below). Or click Get email format to check with Hunter first.`
        : 'Research found no format. Paste one if you know it, or use Get email format (Hunter).'));
    }
    sec.append(form);
    sections.push(sec);
  }

  const T = {};
  const field = (k, label, rows) => { T[k] = rows ? el('textarea', { rows, value: job[k] ?? '' }) : el('input', { value: job[k] ?? '' }); return el('label', {}, label, T[k]); };
  const saveTemplates = () => api(`/api/jobs/${id}/templates`, Object.fromEntries(Object.entries(T).map(([k, e]) => [k, e.value])));
  // The outreach rules: under 75 words, no em dashes, no pointing at gaps. Flag it while editing.
  // A gap ("I still need to prove…") hands the reader a reason to say no; lead with a result instead.
  const GAP = /\b(i know i (still )?need to|(still|yet) (need|have) to (prove|learn|build|show|get)|prove (myself|out)|i (lack|don'?t have|haven'?t|have not)( much| any)? (experience|production|shipped)|limited experience|not yet (shipped|proven)|i'?m (still )?new to|my weakness)/i;
  const lint = k => {
    const out = el('small', { className: 'lint' });
    const check = () => {
      const v = T[k].value, n = v.split(/\n\s*best regards/i)[0].trim().split(/\s+/).filter(Boolean).length, dash = v.includes('—'), gap = GAP.exec(v)?.[0];
      out.textContent = `${n} words` + (n > 75 ? ', over the 75-word limit' : '') + (dash ? ', has an em dash' : '') +
        (gap ? `, points at a gap ("${gap}…"): swap it for a result` : '');
      out.className = 'lint' + (n > 75 || dash || gap ? ' warn' : '');
    };
    T[k].addEventListener('input', check);
    check();
    return out;
  };
  // LinkedIn cuts a connection note at 300 characters; count it with a longish first name in.
  const noteLint = k => {
    const out = el('small', { className: 'lint' });
    const check = () => {
      const n = T[k].value.replaceAll('{first_name}', 'Alexandra').length, dash = T[k].value.includes('\u2014');
      out.textContent = `${n} characters with a name in` + (n > 300 ? ', over 300' : '') + (dash ? ', has an em dash' : '');
      out.className = 'lint' + (n > 300 || dash ? ' warn' : '');
    };
    T[k].addEventListener('input', check);
    check();
    return out;
  };
  let emails = null; // folded below the people: you open it to edit, not every visit
  if (job.recruiter_body || job.engineer_body) {
    const kinds = { recruiter: 'To recruiters', engineer: 'To engineers and managers' };
    const panels = {}, tabs = {};
    for (const k of Object.keys(kinds)) {
      panels[k] = el('div', { hidden: k !== 'recruiter' }, field(k + '_subject', 'Subject'), field(k + '_body', 'Email', 13), lint(k + '_body'),
        field(k + '_followup', 'Follow-up 1, the bump (a reply in the same thread on day 7)', 3),
        field(k + '_linkedin', 'LinkedIn connection note (300 characters max)', 3), noteLint(k + '_linkedin'));
      tabs[k] = el('button', { className: 'tab' + (k === 'recruiter' ? ' on' : '') }, `${kinds[k]} (${contacts.filter(c => c.kind === k).length})`);
      tabs[k].onclick = () => { for (const x in kinds) { panels[x].hidden = x !== k; tabs[x].classList.toggle('on', x === k); } };
    }
    emails = el('details', { className: 'emails' }, el('summary', {}, el('h2', {}, 'Emails'),
      el('small', {}, 'Open to read or edit. {first_name} becomes each person\'s first name when it sends.')),
      el('div', { className: 'tabs' }, Object.values(tabs)), Object.values(panels),
      field('value_followup', 'Follow-up 2, add value (day 14, everyone; leave empty to skip it)', 3),
      el('small', { className: 'muted' }, 'Follow-up 3 on day 21 is the same for everyone: "should I keep waiting, or move on? Either way, thanks for your time."'),
      actions(el('button', { className: 'secondary', onclick: act(async () => { await saveTemplates(); notice('Emails saved'); }) }, 'Save emails')));
  }

  const ticks = [], groups = [];
  const sendBtn = el('button');
  const count = () => {
    const n = ticks.filter(([b]) => b.checked).length;
    sendBtn.textContent = `Approve & queue (${n})`;
    sendBtn.disabled = !n;
    for (const [a, mine] of groups) { a.hidden = !mine.length; a.textContent = mine.every(b => b.checked) ? 'Select none' : 'Select all'; }
  };
  const people = el('section', {}, el('div', { className: 'section-head' }, el('h2', {}, `People (${contacts.length})`),
    contacts.length > 0 && el('small', {}, `${emailed} emailed` + (queued ? `, ${queued} queued` : ''))));
  if (queued || tick_error) people.append(queueBox(id, queue, queued, tick_error, reload));
  if (job.opportunity_id) people.append(el('p', { className: 'muted note' }, 'From an opportunity with no posting yet: tick each person yourself. ', el('a', { href: '#/opportunities' }, 'See the evidence')));
  for (const kind of ['recruiter', 'engineer']) {
    const list = contacts.filter(c => c.kind === kind);
    if (!list.length) continue;
    const mine = [], all = el('button', { className: 'link' });
    all.onclick = () => { const on = !mine.every(b => b.checked); mine.forEach(b => { b.checked = on; }); count(); };
    groups.push([all, mine]);
    people.append(el('div', { className: 'group-head' }, el('h3', {}, `${kind === 'recruiter' ? 'Recruiters' : 'Engineers and managers'} (${list.length})`), all));
    for (const c of list) {
      const can = !!c.email && c.status === 'New' && !c.suppressed && !c.dnc && c.address !== 'bounced', risky = RISKY.has(c.address) || !!c.maybe_same || !!job.opportunity_id;
      const box = el('input', { type: 'checkbox', checked: can && !risky, disabled: !can, title: !can ? 'Not sendable' : risky ? 'Not sure about this one: tick to send anyway' : 'Include in this send' });
      box.onchange = count;
      if (can) { ticks.push([box, c]); if (!risky) mine.push(box); }
      const email = el('input', { value: c.email, placeholder: c.preview ? `${c.preview} (accept the format)` : 'no address yet' });
      email.onchange = act(async () => { await api('/api/contacts/' + c.id, { email: email.value }); notice('Address saved'); await reload(); });
      const status = el('select', { className: c.status }, [...new Set([...STATUSES, c.status])].map(s => el('option', { value: s, selected: s === c.status }, s)));
      status.onchange = act(async () => { await api('/api/contacts/' + c.id, { status: status.value }); notice('Status saved'); await reload(); });
      people.append(el('div', { className: 'person ' + c.status }, box,
        el('div', { className: 'who' }, el('strong', {}, c.name), ` · ${c.role}`, c.location && el('div', { className: 'where' }, c.location),
          el('div', { className: 'why' }, c.reason + ' ', /^https?:/.test(c.source) && el('a', { href: c.source, ...ext }, 'source ↗')),
          ...personEvidence(c),
          c.suppressed ? el('div', { className: 'muted' }, c.elsewhere || 'Already emailed from another job') : '',
          c.maybe_same && el('div', { className: 'warn' }, c.maybe_same + ', check before sending'),
          c.in_people && el('div', { className: 'muted' }, 'Also in People'),
          c.dnc && el('div', { className: 'error' }, 'Do not contact: ' + c.dnc),
          c.send_error && el('div', { className: 'error' }, c.send_error),
          c.status === 'Sending' && el('div', { className: 'row-actions' }, el('span', { className: 'muted' }, 'Stuck while sending. Look in Gmail Sent: '),
            el('button', { className: 'link', onclick: act(async () => { await api('/api/contacts/' + c.id, { status: 'Sent' }); notice('Marked sent'); await reload(); }) }, 'It was sent'),
            el('button', { className: 'link', onclick: act(async () => { await api('/api/contacts/' + c.id, { status: 'New' }); notice('Back to New'); await reload(); }) }, 'It was not sent')),
          hookLine(c, reload),
          replyLine(c, reload),
          linkedinLine(c, reload),
          el('button', { className: 'link quiet', onclick: act(async () => {
            await api(`/api/contacts/${c.id}/dnc`, c.dnc ? { undo: true } : {}); notice(c.dnc ? 'Can be contacted again' : `${c.name} won't be contacted on any job`); await reload();
          }) }, c.dnc ? 'Undo do not contact' : 'Do not contact')),
        el('div', {}, email, c.address && el('small', { className: 'addr ' + c.address, title: ADDRESS[c.address][1] },
          ADDRESS[c.address][0], c.email_source && [' · ', el('a', { href: c.email_source, ...ext }, 'where ↗')])),
        status));
    }
  }
  if (!contacts.length) people.append(el('div', { className: 'empty' }, job.status === 'researching' ? 'People appear when research finishes.' : 'No people found.'));
  people.append(addPersonBox(id, reload));

  count();
  sendBtn.onclick = act(async () => {
    const ids = ticks.filter(([b]) => b.checked).map(([, c]) => c.id);
    sendBtn.disabled = true;
    try {
      await saveTemplates();
      const r = await api(`/api/jobs/${id}/queue`, { ids, unsure_ok: true }); // the only way to tick a weak or unsure one is by hand
      notice(`Queued ${r.queued}. The app sends them in the background, so you can close this tab.`);
      await reload();
    } finally { sendBtn.disabled = false; }
  });
  if (ticks.length) {
    people.append(el('div', { className: 'sendbar' }, sendBtn,
      el('small', {}, 'Sent from your Gmail in the background with your resume: Hunter-found addresses first, then 3 built ones as a test, the rest once they don\'t bounce.'),
      new Date().getDay() === 1 && el('small', { className: 'warn' }, 'It\'s Monday. Outreach tends to land better on Wednesday or Thursday.')));
  }
  sections.push(people);
  if (emails) sections.push(emails);

  paint(v, ...sections);
}

// The LinkedIn side of one person: the note to paste, their profile, and where the request stands. Sending is by hand.
// What a reply meant. You set it (the app only sees that a reply came, not what it says); it feeds the Stats headline.
const RUN_KIND = { job_id: 'Job research', opp_id: 'Opportunity investigation', leads: 'Morning leads', review: 'Daily review', people: 'People', posts: 'Posts', weekly: 'Weekly fixes' };
const REPLY_TYPE = { positive: 'Positive', meeting: 'Meeting', interview: 'Interview', referral: 'Referral', negative: 'Not interested', unsubscribe: 'Unsubscribe' };
function replyLine(c, reload) {
  if (c.status !== 'Replied' && !c.reply_type) return null;
  const pick = el('select', { ariaLabel: 'What the reply meant' }, el('option', { value: '' }, 'What did they say?'),
    Object.entries(REPLY_TYPE).map(([k, label]) => el('option', { value: k, selected: k === c.reply_type }, label)));
  pick.onchange = act(async () => {
    await api(`/api/contacts/${c.id}/reply`, { type: pick.value });
    notice(pick.value === 'unsubscribe' ? `${c.name} won't be contacted again on any job` : 'Saved');
    await reload();
  });
  return el('div', { className: 'reply-line' }, pick);
}

// The personal first line that replaces the email's line one for this person. Editable until the email goes out.
function hookLine(c, reload) {
  const open = ['New', 'Queued'].includes(c.status);
  if (!c.hook && !open) return null;
  const input = el('input', { value: c.hook, placeholder: 'Personal first line (optional): replaces line one of the email', ariaLabel: 'Personal first line', maxLength: 1000, disabled: !open });
  input.onchange = act(async () => { await api('/api/contacts/' + c.id, { hook: input.value }); notice(input.value.trim() ? 'First line saved' : 'First line removed'); await reload(); });
  const line = el('div', { className: 'hook-line', hidden: !c.hook }, input, c.hook && c.hook_url && el('a', { href: c.hook_url, ...ext }, 'from ↗'));
  if (c.hook) return line;
  const add = el('button', { className: 'link quiet', onclick: () => { add.remove(); line.hidden = false; input.focus(); } }, 'Add a personal first line');
  return el('div', {}, add, line);
}

function linkedinLine(c, reload) {
  const mark = (status, label, cls = 'link') => el('button', { className: cls, onclick: act(async () => { await api(`/api/contacts/${c.id}/linkedin`, { status }); await reload(); }) }, label);
  const n = c.linkedin_note.length;
  return el('div', { className: 'li-line' },
    c.linkedin_note && el('div', { className: 'li-note' }, c.linkedin_note, el('small', { className: n > 300 ? 'warn' : 'muted' }, ` ${n}/300`)),
    el('div', { className: 'row-actions' }, c.linkedin_note && copyButton(c.linkedin_note, 'Copy note'),
      el('a', { href: c.linkedin_url, ...ext }, /linkedin\.com\/in\//.test(c.linkedin_url) ? 'Open LinkedIn ↗' : 'Search LinkedIn ↗'),
      c.linkedin === '' ? mark('sent', 'Request sent')
        : c.linkedin === 'sent' ? [el('span', { className: 'muted' }, 'Request sent ·'), mark('accepted', 'Accepted'), mark('', 'Undo')]
        : [el('span', { className: 'tag-sent' }, 'Connected'), mark('', 'Undo')]));
}

// Someone you found yourself. Leave the email empty and the app builds it from the company's format once you accept it.
function addPersonBox(id, reload) {
  const name = el('input', { placeholder: 'Name', ariaLabel: 'Name', maxLength: 200 }), role = el('input', { placeholder: 'Role (optional)', ariaLabel: 'Role', maxLength: 300 });
  const email = el('input', { type: 'email', placeholder: 'Email (optional)', ariaLabel: 'Email', maxLength: 254 });
  const kind = el('select', { ariaLabel: 'Kind' }, el('option', { value: 'engineer' }, 'Engineer or manager'), el('option', { value: 'recruiter' }, 'Recruiter'));
  const b = el('button', { className: 'secondary' }, 'Add person');
  b.onclick = act(async () => {
    if (!name.value.trim()) return name.focus();
    b.disabled = true;
    try { await api(`/api/jobs/${id}/contacts`, { name: name.value, role: role.value, email: email.value, kind: kind.value }); notice(name.value.trim() + ' added'); await reload(); }
    finally { b.disabled = false; }
  });
  return el('div', { className: 'add-person' }, el('h3', {}, 'Add someone you found'), el('div', { className: 'run-box' }, name, role, email, kind, b),
    el('small', {}, 'No email? Leave it empty: it is built from the company\'s email format once that\'s accepted.'));
}

// Where the background queue stands for this job: paused companies, format tests waiting on bounces, errors.
function queueBox(id, queue, queued, tickError, reload) {
  const PROVIDER = { google: 'Google-hosted', microsoft: 'Microsoft 365', other: 'unknown mail host' };
  const time = iso => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const lines = (queue || []).map(q => {
    if (q.paused) {
      return el('p', { className: 'warn' }, `Paused at ${q.domain}: ${q.bounced} bounced. The format may be wrong, or those people left. Fix the format, or resume if it looks fine. `,
        el('button', { className: 'link', onclick: act(async () => { await api('/api/domains/resume', { domain: q.domain }); notice('Resumed ' + q.domain); await reload(); }) }, 'Resume'));
    }
    if (q.waitUntil && q.waitUntil > new Date().toISOString() && q.waitUntil < '9999') {
      return el('p', {}, `Testing the format at ${q.domain} (${PROVIDER[q.provider] || 'mail host'}): the rest goes after ${time(q.waitUntil)} if nothing bounces.`);
    }
    return el('p', {}, `Sending to ${q.domain}, one email a minute.`);
  });
  return el('div', { className: 'queue' },
    tickError && el('p', { className: 'error' }, 'Background sending stopped: ' + tickError),
    lines,
    actions(el('small', {}, `${queued} queued. Refresh to see progress.`),
      queued > 0 && el('button', { className: 'link', onclick: act(async () => { await api(`/api/jobs/${id}/stop`, {}); notice('Queue stopped'); await reload(); }) }, 'Stop sending')));
}

// ---------- profile ----------
const toBase64 = file => new Promise((ok, bad) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(',')[1]);
  r.onerror = () => bad(r.error);
  r.readAsDataURL(file);
});

async function profileView(v) {
  const p = await api('/api/profile');
  const f = {};
  const field = (k, label, hint, rows) => {
    f[k] = rows ? el('textarea', { rows, value: p[k] || '' }) : el('input', { value: p[k] || '' });
    return el('label', {}, label, hint && el('small', {}, ' · ' + hint), f[k]);
  };
  const file = el('input', { type: 'file', accept: 'application/pdf' });
  const save = el('button', {}, 'Save profile');
  save.onclick = act(async () => {
    const body = Object.fromEntries(Object.entries(f).map(([k, e]) => [k, e.value]));
    const pdf = file.files[0];
    if (pdf) {
      if (pdf.size > 1048576) throw Error('Resume must be under 1 MB');
      body.resume_name = pdf.name;
      body.resume_b64 = await toBase64(pdf);
    }
    await api('/api/profile', body);
    notice('Profile saved');
    await profileView(v);
  });
  paint(v, el('section', {}, el('h1', {}, 'Profile'),
    el('p', { className: 'muted' }, 'Every research run reads this to pick people and write your emails.'),
    two(field('signature_name', 'Your name', 'the sender name'), field('location', 'Where you live', 'targets people near the job')),
    two(field('github_url', 'GitHub URL'), field('linkedin_url', 'LinkedIn URL')),
    el('label', {}, 'Resume', el('small', {}, ' · PDF under 1 MB, attached to every email '),
      el('span', { className: 'badge plain ' + (p.has_resume ? 'ready' : 'failed') }, p.has_resume ? p.resume_name : 'none uploaded'), file),
    field('work_auth', 'Work authorization', 'e.g. F-1 OPT, will need H-1B sponsorship · research checks jobs and programs against it'),
    field('notes', 'Anything else worth mentioning', 'projects, roles you want, relocation', 6),
    actions(save)), googleSection(), hunterSection());
}

// Which Google account sends, and a way back to Google's permission screen.
function googleSection() {
  const info = el('p', { className: 'muted note' }, 'Checking Google…');
  api('/api/me').then(me => {
    info.textContent = !me.email ? 'Not connected.' : me.missing?.length
      ? `Signed in as ${me.email}, but Gmail can't ${me.missing.join(' or ')}. ${RECONNECT}`
      : `Signed in as ${me.email}. Sending and reading replies are allowed.`;
  }).catch(e => { info.textContent = e.message; });
  return el('section', {}, el('h2', {}, 'Google account'), info,
    actions(el('button', { className: 'secondary', onclick: () => { location.href = '/auth/login'; } }, 'Reconnect Google')));
}

// Hunter finds each company's email format and some real addresses. Pasting another account's key switches accounts.
function hunterSection() {
  const key = el('input', { type: 'password', placeholder: 'Paste a Hunter API key', autocomplete: 'off' });
  const info = el('p', { className: 'muted note' }, 'Checking Hunter…');
  const show = h => {
    if (!h.configured) info.textContent = 'No key saved yet. Research skips Hunter until you add one.';
    else info.textContent = h.error ? hunterLine(h) : `${h.plan} plan: ${h.remaining} credits left ${hunterLine(h)}`;
  };
  const save = el('button', { className: 'secondary' }, 'Save key');
  save.onclick = act(async () => { save.disabled = true; try { show(await api('/api/hunter', { key: key.value })); key.value = ''; notice('Hunter key saved'); } finally { save.disabled = false; } });
  api('/api/hunter').then(show).catch(e => { info.textContent = e.message; });
  return el('section', {}, el('h2', {}, 'Hunter'),
    el('p', { className: 'muted note' }, 'Finds each company\'s email format and some real addresses, 1 credit per new company. To switch accounts, paste the other account\'s key. Research uses it from the next run. ',
      el('a', { href: 'https://hunter.io/api-keys', ...ext }, 'Find your key ↗')),
    info, el('label', {}, 'API key', key), actions(save));
}

// ---------- routing + capture from the extension ----------
// Small counts next to Leads and Review in the top bar, so nothing new hides on another page.
// Google lets you untick the Gmail boxes at sign-in; keep a bar on every page until both are granted.
const RECONNECT = "Signing in again shows Google's permission screen; tick every Gmail box.";
function gmailBar(missing) {
  $('gmail-bar')?.remove();
  if (!missing.length) return;
  document.querySelector('main').before(el('div', { id: 'gmail-bar', className: 'gmail-bar', role: 'alert' },
    el('span', {}, el('strong', {}, 'Gmail permission missing: '), `the app can't ${missing.join(' or ')}. `, RECONNECT),
    el('a', { href: '/auth/login', className: 'button-link' }, 'Grant Gmail access')));
}
// Stages that wait on Akshay; Today lists these first and the sidebar counts them.
const NEEDS = ['Approve format', 'Ready to send', 'Research failed', 'No people found', 'No sendable addresses'];
function navCounts() {
  api('/api/me').then(me => gmailBar(me.missing || [])).catch(() => {});
  Promise.all([api('/api/jobs'), api('/api/leads'), api('/api/suggestions'), api('/api/posts'), api('/api/people')]).then(([jobs, leads, tips, posts, people]) => {
    const set = (hash, n) => { const a = document.querySelector(`nav a[href="${hash}"]`); if (a) a.dataset.count = n || ''; };
    set('#/', jobs.filter(j => NEEDS.includes(j.stage)).length + jobs.filter(j => j.reply).length);
    set('#/jobs', jobs.length);
    set('#/leads', leads.filter(l => !l.job_id).length); set('#/review', tips.filter(s => s.status === 'open').length);
    set('#/posts', posts.filter(p => p.status === 'draft').length); set('#/people', people.filter(p => p.status === 'new').length);
  }).catch(() => {});
}
// Light or dark: the head script picked one; this button flips it and remembers the choice.
function themeButton() {
  const b = $('theme'), now = () => document.documentElement.dataset.theme;
  const label = () => { b.textContent = now() === 'dark' ? 'Light mode' : 'Dark mode'; };
  b.onclick = () => { localStorage.theme = document.documentElement.dataset.theme = now() === 'dark' ? 'light' : 'dark'; label(); };
  matchMedia('(prefers-color-scheme: dark)').onchange = e => { if (!localStorage.theme) { document.documentElement.dataset.theme = e.matches ? 'dark' : 'light'; label(); } };
  label();
}
themeButton();
async function route() {
  $('message').replaceChildren();
  document.title = 'Outreach Lite';
  const h = location.hash;
  const page = h.startsWith('#/job/') ? '#/jobs' : ['#/jobs', '#/leads', '#/opportunities', '#/posts', '#/people', '#/review', '#/stats', '#/profile'].find(p => h.startsWith(p)) || '#/';
  for (const a of document.querySelectorAll('nav a')) a.hash === page ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current');
  navCounts();
  scrollTo({ top: 0, behavior: 'instant' });
  const v = ++view;
  $('app').classList.add('busy');
  try {
    if (h.startsWith('#/job/')) await jobView(Number(h.slice(6)), v);
    else if (h === '#/profile') await profileView(v);
    else if (h === '#/leads') await leadsView(v);
    else if (h === '#/opportunities') await opportunitiesView(v);
    else if (h === '#/posts') await postsView(v);
    else if (h === '#/people') await peopleView(v);
    else if (h === '#/review') await reviewView(v);
    else if (h === '#/stats') await statsView(v);
    else if (h === '#/jobs') await jobsView(v);
    else await todayView(v);
  } catch (e) {
    if (v === view) handle(e);
  } finally {
    if (v === view) $('app').classList.remove('busy');
  }
}

async function capture() {
  if (location.hash.startsWith('#capture=')) {
    sessionStorage.setItem('capture', decodeURIComponent(location.hash.slice(9)));
    history.replaceState(null, '', '/#/');
  }
  const raw = sessionStorage.getItem('capture');
  if (!raw) return false;
  try {
    const job = JSON.parse(raw);
    let r;
    try { r = await api('/api/jobs', job); } catch (e) {
      if (e.status !== 409 || !confirm(e.message)) throw e;
      r = await api('/api/jobs', { ...job, force: true });
    }
    sessionStorage.removeItem('capture');
    location.hash = '#/job/' + r.id;
    return true;
  } catch (e) {
    if (e.status === 401) { location.href = '/auth/login'; return true; } // capture survives the sign-in round trip
    sessionStorage.removeItem('capture');
    notice('Could not save the captured job: ' + e.message);
    return false;
  }
}

const start = () => capture().then(done => { if (!done) route(); });
window.onhashchange = start;
start();
