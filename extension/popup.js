const APP_URL = 'https://outreach-lite.akshayviswanathgrad.workers.dev';
const $ = id => document.getElementById(id);
let page = { url: '', text: '', description: '' };

// Fallback when the page has no structured job data: common job-page titles.
function guess(t) {
  t = t.replace(/^\(\d+\)\s*/, ''); // LinkedIn's "(3) " notification count
  let m = t.match(/^Job Application for (.+) at (.+)$/); // Greenhouse
  if (m) return { title: m[1], company: m[2] };
  m = t.match(/^(.+?) hiring (.+?)(?: in .+)? \| LinkedIn$/); // LinkedIn (signed out)
  if (m) return { title: m[2], company: m[1] };
  const [title = '', company = ''] = t.split(' | '); // "Role | Company | Site" (LinkedIn signed in, many others)
  return { title, company };
}

// Runs inside the job page (and its same-site frames), so it must be self-contained.
// Most job sites (Workday, Lever, Ashby, iCIMS, SmartRecruiters...) publish a schema.org JobPosting for Google Jobs.
function readPage() {
  const find = o => {
    if (!o || typeof o !== 'object') return null;
    if ([].concat(o['@type']).includes('JobPosting')) return o;
    for (const v of Object.values(o)) { const r = find(v); if (r) return r; }
    return null;
  };
  let jp = null;
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try { jp = find(JSON.parse(s.textContent)); } catch { /* ignore bad JSON */ }
    if (jp) break;
  }
  // Descriptions are HTML, sometimes HTML-escaped twice; DOMParser decodes without running anything.
  const toText = html => {
    let s = String(html || '');
    for (let i = 0; i < 2; i++) s = new DOMParser().parseFromString(s.replace(/<(br|\/p|\/li|\/h\d|\/div|\/ul)[^>]*>/gi, '\n'), 'text/html').body.textContent;
    return s.replace(/\n{3,}/g, '\n\n').trim();
  };
  const addr = jp && [].concat(jp.jobLocation || [])[0]?.address;
  const place = addr ? [addr.addressLocality, addr.addressRegion].filter(x => typeof x === 'string' && x).join(', ') : '';
  const location = [jp?.jobLocationType === 'TELECOMMUTE' && 'Remote', place].filter(Boolean).join(' / ');
  return {
    title: document.title,
    ogTitle: document.querySelector('meta[property="og:title"]')?.content || '',
    selection: window.getSelection()?.toString() || '',
    text: document.body?.innerText.slice(0, 30000) || '',
    job: jp ? { title: jp.title || '', company: jp.hiringOrganization?.name || '', location, description: toText(jp.description).slice(0, 30000) } : null,
  };
}

// Read the active tab only when the popup is opened (activeTab permission).
(async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    page.url = tab.url || '';
    let results;
    try { results = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: readPage }); }
    catch { results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readPage }); }
    const frames = results.filter(r => r.result).sort((a, b) => a.frameId - b.frameId).map(r => r.result);
    const job = frames.map(f => f.job).find(Boolean);
    const g = guess(frames[0].title);
    $('title').value = job?.title || g.title || frames[0].ogTitle;
    $('company').value = job?.company || g.company;
    $('location').value = job?.location || '';
    $('desc').value = frames.map(f => f.selection).find(Boolean) || '';
    page.description = job?.description || '';
    page.text = frames.map(f => f.text).filter(Boolean).join('\n\n').slice(0, 30000);
    if (!$('title').value || !$('company').value) $('message').textContent = 'Fill in what is missing, then send.';
  } catch {
    $('message').textContent = 'Could not read this page. Paste the job details, or add it by hand in the dashboard.';
  }
})();

$('send').onclick = () => {
  const location = $('location').value.trim();
  const where = location ? `Job location: ${location}\n\n` : '';
  const job = {
    title: $('title').value.trim(), company: $('company').value.trim(), url: page.url,
    description: $('desc').value.trim() || page.description || page.text,
    page_text: (where + (page.description || '') + '\n\n' + page.text).slice(0, 30000),
  };
  if (!job.title || !job.company) { $('message').textContent = 'Fill in the title and company.'; return; }
  // Reuse an open dashboard tab (and bring it forward) instead of opening a new one every time.
  const url = `${APP_URL}/#capture=${encodeURIComponent(JSON.stringify(job))}`;
  chrome.tabs.query({ url: APP_URL + '/*' }, ([tab]) => {
    if (!tab) return chrome.tabs.create({ url });
    chrome.tabs.update(tab.id, { url, active: true });
    chrome.windows.update(tab.windowId, { focused: true });
    window.close();
  });
};
