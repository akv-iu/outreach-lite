// Outreach Lite dashboard. Hash routes: #/ (jobs + follow-ups), #/job/<id>, #/profile. #capture=<json> comes from the extension.
const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.flat().filter(k => k != null && k !== '')); return e; };
const STATUSES = ['New', 'Sent', 'Replied', 'Bounced', 'Closed'];
const ext = { target: '_blank', rel: 'noopener noreferrer' };

function notice(msg) {
  $('message').replaceChildren(msg, /Sign in/.test(msg) ? el('a', { href: '/auth/login' }, ' Sign in') : '');
}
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

function signIn() {
  $('app').replaceChildren(el('section', {}, el('h2', {}, 'Sign in'), el('p', {}, 'Sign in with your Google account to continue.'),
    el('button', { onclick: () => { location.href = '/auth/login'; } }, 'Sign in with Google')));
}

// ---------- home: follow-ups due + jobs ----------
async function homeView() {
  let syncMsg = '';
  try {
    const s = await api('/api/sync', {});
    if (s.changed) syncMsg = `${s.changed} contact(s) updated from Gmail`;
  } catch (e) {
    if (sessionExpired(e)) throw e;
    syncMsg = 'Gmail check skipped: ' + e.message;
  }
  const [ups, jobs, prof] = await Promise.all([api('/api/followups'), api('/api/jobs'), api('/api/profile')]);
  const missing = [!prof.location && 'where you live', !prof.has_resume && 'your resume'].filter(Boolean);
  const setup = missing.length ? el('section', { className: 'notice' }, el('strong', {}, 'Finish your profile: '), `add ${missing.join(' and ')}. `,
    'Research uses it to pick people near the job and to write your emails. ', el('a', { href: '#/profile' }, 'Open profile')) : '';

  const fu = el('section', {}, el('h2', {}, `Follow-ups due (${ups.length})`));
  if (!ups.length) fu.append(el('p', { className: 'muted' }, 'Nothing due.'));
  const sendOne = async u => { await api(`/api/contacts/${u.id}/followup`, {}); u.box.remove(); };
  for (const u of ups) {
    const btn = el('button', { onclick: act(async () => { btn.disabled = true; await sendOne(u); notice('Follow-up sent to ' + u.name); }) }, 'Send');
    u.box = el('div', { className: 'row' },
      el('div', {}, el('strong', {}, u.name), ` · ${u.company} — ${u.title}`, el('br'), el('small', {}, u.email), el('pre', {}, u.text)), btn);
    fu.append(u.box);
  }
  if (ups.length > 1) {
    const all = el('button', {}, 'Send all due');
    all.onclick = act(async () => {
      all.disabled = true;
      let n = 0;
      for (const u of ups.filter(x => x.box.isConnected)) {
        try { await sendOne(u); n++; notice(`Sent ${n}/${ups.length}`); } catch (e) { notice(`${u.name}: ${e.message}`); if (e.status === 401) break; }
      }
    });
    fu.append(el('div', { className: 'actions' }, all));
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
      const r = await api('/api/jobs', { title: v.title, company: v.company, url: v.url, description: v.description, page_text: where + v.description });
      location.hash = '#/job/' + r.id;
    } finally { addBtn.disabled = false; }
  });
  const add = el('section', {}, el('details', {}, el('summary', {}, el('strong', {}, 'Add a job by hand')),
    el('p', { className: 'muted' }, 'For job sites the extension can\'t read. Paste the posting and research starts the same way.'),
    el('div', { className: 'two' }, el('label', {}, 'Job title', f.title), el('label', {}, 'Company', f.company)),
    el('div', { className: 'two' }, el('label', {}, 'Job location', f.location), el('label', {}, 'Job URL (optional)', f.url)),
    el('label', {}, 'Job description', f.description),
    el('div', { className: 'actions' }, addBtn)));

  const js = el('section', {}, el('h2', {}, 'Jobs'));
  if (!jobs.length) js.append(el('p', { className: 'muted' }, 'No jobs yet. Open a job posting and click the Outreach Lite extension.'));
  for (const j of jobs) {
    js.append(el('div', { className: 'row' }, el('a', { href: '#/job/' + j.id }, `${j.company} · ${j.title}`),
      el('span', {}, el('span', { className: 'badge ' + j.status }, j.status), ` ${j.sent}/${j.contacts} sent`)));
  }
  $('app').replaceChildren(...[setup, fu, add, js].filter(Boolean));
  if (syncMsg) notice(syncMsg);
}

// ---------- one job: format approval, emails, people, send ----------
async function jobView(id) {
  const { job, pattern, contacts } = await api('/api/jobs/' + id);
  const reload = () => jobView(id).catch(handle);
  const sections = [];

  const head = el('section', {}, el('h2', {}, `${job.company} · ${job.title}`),
    el('p', {}, el('span', { className: 'badge ' + job.status }, job.status),
      job.url ? [' ', el('a', { href: job.url, ...ext }, 'Job posting')] : '',
      job.session_url ? [' · ', el('a', { href: job.session_url, ...ext }, 'Research run')] : ''));
  if (job.status === 'researching') head.append(el('p', {}, 'Research is running (usually 5–15 minutes). Click Refresh to check.'));
  if (job.error) head.append(el('p', { className: 'error' }, job.error));
  head.append(el('div', { className: 'actions' },
    el('button', { className: 'secondary', onclick: reload }, 'Refresh'),
    el('button', { className: 'secondary', onclick: act(async () => { await api(`/api/jobs/${id}/retry`, {}); notice('Research restarted'); await reload(); }) }, 'Retry research')));
  sections.push(head);

  if (job.domain) {
    const approved = !!pattern?.approved_at;
    const dom = el('input', { value: job.domain }), pat = el('input', { value: pattern?.pattern || '', placeholder: '{first}.{last}' });
    sections.push(el('section', {}, el('h2', {}, approved ? 'Email format (approved)' : 'Approve the email format'),
      el('div', { className: 'two' }, el('label', {}, 'Domain', dom), el('label', {}, 'Format', pat)),
      el('p', { className: 'muted' }, pattern?.evidence ? 'Evidence: ' + pattern.evidence : 'No evidence found. Paste the format if you know it.'),
      el('p', { className: 'muted' }, `Tokens: {first} {last} {f} {l}. Example: {first}.{last} → jane.doe@${job.domain}`),
      el('div', { className: 'actions' }, el('button', {
        onclick: act(async () => { await api('/api/patterns', { job_id: id, domain: dom.value, pattern: pat.value }); notice('Format approved, addresses filled in'); await reload(); }),
      }, approved ? 'Update format' : 'Accept format'))));
  }

  const T = {};
  const field = (k, label, rows) => { T[k] = rows ? el('textarea', { rows, value: job[k] }) : el('input', { value: job[k] }); return el('label', {}, label, T[k]); };
  const saveTemplates = () => api(`/api/jobs/${id}/templates`, Object.fromEntries(Object.entries(T).map(([k, e]) => [k, e.value])));
  sections.push(el('section', {}, el('h2', {}, 'Emails'),
    el('p', { className: 'muted' }, '{first_name} is replaced with each person\'s first name when it sends.'),
    el('div', { className: 'two' },
      el('div', {}, el('h3', {}, 'Recruiters'), field('recruiter_subject', 'Subject'), field('recruiter_body', 'Email', 10), field('recruiter_followup', 'Follow-up', 4)),
      el('div', {}, el('h3', {}, 'Engineers'), field('engineer_subject', 'Subject'), field('engineer_body', 'Email', 10), field('engineer_followup', 'Follow-up', 4))),
    el('div', { className: 'actions' }, el('button', { className: 'secondary', onclick: act(async () => { await saveTemplates(); notice('Emails saved'); }) }, 'Save emails'))));

  const ticks = [];
  const people = el('section', {}, el('h2', {}, `People (${contacts.length})`));
  for (const kind of ['recruiter', 'engineer']) {
    const list = contacts.filter(c => c.kind === kind);
    if (!list.length) continue;
    people.append(el('h3', {}, `${kind === 'recruiter' ? 'Recruiters' : 'Engineers'} (${list.length})`));
    for (const c of list) {
      const can = !!c.email && c.status === 'New' && !c.suppressed;
      const box = el('input', { type: 'checkbox', checked: can, disabled: !can });
      if (can) ticks.push([box, c]);
      const email = el('input', { value: c.email, placeholder: 'no address yet' });
      email.onchange = act(async () => { await api('/api/contacts/' + c.id, { email: email.value }); notice('Address saved'); await reload(); });
      const status = el('select', {}, [...new Set([...STATUSES, c.status])].map(s => el('option', { value: s, selected: s === c.status }, s)));
      status.onchange = act(async () => { await api('/api/contacts/' + c.id, { status: status.value }); notice('Status saved'); await reload(); });
      people.append(el('div', { className: 'person' }, box,
        el('div', {}, el('strong', {}, c.name), ` · ${c.role}`, c.location ? el('span', { className: 'muted' }, ` · ${c.location}`) : '', el('br'), el('small', {}, c.reason + ' '), el('a', { href: c.source, ...ext }, 'source'),
          c.suppressed ? el('div', { className: 'muted' }, 'Already emailed from another job') : '',
          c.send_error ? el('div', { className: 'error' }, c.send_error) : ''),
        el('div', {}, email, el('small', {}, c.email_origin ? 'from ' + c.email_origin : '')),
        status));
    }
  }
  if (!contacts.length) people.append(el('p', { className: 'muted' }, job.status === 'researching' ? 'People appear when research finishes.' : 'No people found.'));

  const sendBtn = el('button');
  const count = () => { const n = ticks.filter(([b]) => b.checked).length; sendBtn.textContent = `Approve & send (${n})`; sendBtn.disabled = !n; };
  ticks.forEach(([b]) => { b.onchange = count; });
  count();
  sendBtn.onclick = act(async () => {
    const todo = ticks.filter(([b]) => b.checked).map(([, c]) => c);
    sendBtn.disabled = true;
    await saveTemplates();
    let sent = 0, failed = 0, last = '';
    for (const c of todo) {
      try { await api(`/api/contacts/${c.id}/send`, {}); sent++; } catch (e) { failed++; last = e.message; if (e.status === 401) break; }
      notice(`Sent ${sent}/${todo.length}` + (failed ? `, ${failed} failed` : ''));
    }
    await reload();
    notice(`Done: sent ${sent}/${todo.length}` + (failed ? `, ${failed} failed. Last error: ${last}` : ''));
  });
  people.append(el('div', { className: 'actions' }, sendBtn, el('small', { className: 'muted' }, 'Sends from your Gmail, one at a time, with your resume attached.')));
  sections.push(people);

  $('app').replaceChildren(...sections);
}

// ---------- profile ----------
const toBase64 = file => new Promise((ok, bad) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(',')[1]);
  r.onerror = () => bad(r.error);
  r.readAsDataURL(file);
});

async function profileView() {
  const p = await api('/api/profile');
  const f = {};
  const field = (k, label, rows) => { f[k] = rows ? el('textarea', { rows, value: p[k] || '' }) : el('input', { value: p[k] || '' }); return el('label', {}, label, f[k]); };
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
    await profileView();
  });
  $('app').replaceChildren(el('section', {}, el('h2', {}, 'Profile'),
    el('p', { className: 'muted' }, 'Every research run reads this to write your emails.'),
    field('signature_name', 'Your name (used as the email sender name)'),
    field('location', 'Where you live (city, state). Used to target people near the job and to say you are local'),
    el('div', { className: 'two' }, field('github_url', 'GitHub URL'), field('linkedin_url', 'LinkedIn URL')),
    field('notes', 'Anything else worth mentioning: projects, what roles you want, location, work authorization', 6),
    el('label', {}, 'Resume (PDF, under 1 MB) ', el('small', {}, p.has_resume ? 'Current: ' + p.resume_name : 'None uploaded'), file),
    el('div', { className: 'actions' }, save)));
}

// ---------- routing + capture from the extension ----------
async function route() {
  $('message').replaceChildren();
  const h = location.hash;
  try {
    if (h.startsWith('#/job/')) await jobView(Number(h.slice(6)));
    else if (h === '#/profile') await profileView();
    else await homeView();
  } catch (e) { handle(e); }
}

async function capture() {
  if (location.hash.startsWith('#capture=')) {
    sessionStorage.setItem('capture', decodeURIComponent(location.hash.slice(9)));
    history.replaceState(null, '', '/#/');
  }
  const raw = sessionStorage.getItem('capture');
  if (!raw) return false;
  try {
    const r = await api('/api/jobs', JSON.parse(raw));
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
