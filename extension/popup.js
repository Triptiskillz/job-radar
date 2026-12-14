const $ = (s) => document.querySelector(s);
const LPA = (n) => (n == null ? 'not set' : `${+(n / 1e5).toFixed(2)} LPA`);

(async () => {
  const { auto = true, base = 'http://localhost:4321', key = '' } = await chrome.storage.local.get(['auto', 'base', 'key']);
  $('#base').value = base; $('#key').value = key; $('#dash').href = base;
  $('#saveSrv').onclick = async () => {
    await chrome.storage.local.set({ base: $('#base').value.trim() || 'http://localhost:4321', key: $('#key').value });
    await chrome.runtime.sendMessage({ type: 'settingsChanged' });
    location.reload();
  };
  $('#auto').checked = auto;
  $('#auto').onchange = (e) => chrome.storage.local.set({ auto: e.target.checked });

  const ctx = await chrome.runtime.sendMessage({ type: 'context', fresh: true });
  if (!ctx?.ok) { $('#status').innerHTML = `<span class="bad">${ctx?.error ?? 'No response'}</span>`; $('#srv').open = true; return; }
  const p = ctx.profile;
  const c = p.compensation;
  $('#status').textContent = `${p.firstName} ${p.lastName} · CTC ${LPA(c.currentCtcInr)} → ${LPA(c.expectedCtcInr.ahmedabadOrRemote)} / ${LPA(c.expectedCtcInr.elsewhere)}`;
  const j = ctx.recent?.[0];
  if (j) {
    const mins = Math.round((Date.now() - Date.parse(j.apply_started_at)) / 60000);
    $('#job').textContent = `Last Apply click: ${j.title} — ${j.company} (${mins} min ago)`;
  }
  const missing = [];
  if (p.noticePeriodDays == null) missing.push('notice period');
  if (p.willingToRelocate == null) missing.push('relocation');
  if (!p.resumeName) missing.push('resume file');
  if (missing.length) $('#missing').textContent = `Not set in config/profile.json: ${missing.join(', ')} — those fields are left for you.`;
})();

$('#fill').onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'fill' });
  } catch {
    // page isn't covered by the content script (or loaded before install) → inject it now
    await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => { window.__jobRadarManual = true; } });
    await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['autofill.js'] });
  }
  window.close();
};
