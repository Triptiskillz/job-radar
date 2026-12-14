// Talks to the Job Radar server (the content script can't, because of the page's CORS rules).
// Server URL and password are set in the popup: http://localhost:4321 (local) or your Vercel URL + password (hosted).
const DEFAULT_BASE = 'http://localhost:4321';
let cache = null;
let cacheAt = 0;

async function server() {
  const { base = DEFAULT_BASE, key = '' } = await chrome.storage.local.get(['base', 'key']);
  return { base: base.replace(/\/+$/, ''), key };
}

async function api(path, init = {}) {
  const { base, key } = await server();
  const r = await fetch(base + path, { ...init, headers: { 'X-Job-Radar': '1', ...(key ? { 'X-Job-Radar-Key': key } : {}), ...(init.headers || {}) } });
  if (r.status === 401) throw new Error('Wrong or missing password: set it in the extension popup');
  if (!r.ok) throw new Error(`Job Radar server answered ${r.status} for ${path}`);
  return r;
}

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function handle(msg) {
  switch (msg.type) {
    case 'context': {
      if (!cache || msg.fresh || Date.now() - cacheAt > 5_000) {
        cache = await (await api('/api/autofill')).json();
        cacheAt = Date.now();
      }
      const { auto = true } = await chrome.storage.local.get('auto');
      return { ok: true, auto, ...cache };
    }
    case 'resume': {
      const r = await api('/api/resume');
      return { ok: true, name: decodeURIComponent(r.headers.get('X-Filename') || 'resume.pdf'), b64: toBase64(await r.arrayBuffer()) };
    }
    case 'markApplied': {
      await api(`/api/jobs/${encodeURIComponent(msg.jobId)}/status`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'applied' }),
      });
      cache = null;
      return { ok: true };
    }
    case 'settingsChanged':
      cache = null;
      return { ok: true };
    default:
      return { ok: false, error: 'unknown message' };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  handle(msg).then(reply, async (e) => reply({ ok: false, error: e.message.includes('Failed to fetch') ? `Can't reach Job Radar at ${(await server()).base}` : e.message }));
  return true; // async reply
});
