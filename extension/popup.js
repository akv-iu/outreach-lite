const APP_URL = 'https://outreach-lite.akshayviswanathgrad.workers.dev';
const $ = id => document.getElementById(id);
let page = { url: '', text: '' };

// Best-effort title/company from common job-page titles; the user can edit either field.
function guess(t) {
  let m = t.match(/^Job Application for (.+) at (.+)$/); // Greenhouse
  if (m) return { title: m[1], company: m[2] };
  m = t.match(/^(.+?) hiring (.+?)(?: in .+)? \| LinkedIn$/); // LinkedIn
  if (m) return { title: m[2], company: m[1] };
  const [title = '', company = ''] = t.split(' | ');
  return { title, company };
}

// Read the active tab only when the popup is opened (activeTab permission).
(async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    page.url = tab.url || '';
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({ title: document.title, selection: window.getSelection()?.toString() || '', text: document.body?.innerText.slice(0, 30000) || '' }),
    });
    const { title, company } = guess(r.result.title);
    $('title').value = title;
    $('company').value = company;
    $('desc').value = r.result.selection;
    page.text = r.result.text;
  } catch {
    $('message').textContent = 'Could not read this page. Paste the job details.';
  }
})();

$('send').onclick = () => {
  const job = { title: $('title').value.trim(), company: $('company').value.trim(), url: page.url, description: $('desc').value.trim() || page.text, page_text: page.text };
  if (!job.title || !job.company) { $('message').textContent = 'Fill in the title and company.'; return; }
  chrome.tabs.create({ url: `${APP_URL}/#capture=${encodeURIComponent(JSON.stringify(job))}` });
};
