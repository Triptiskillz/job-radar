import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, openSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { ROOT, STATUSES, kvGet, kvSet, listJobs, listRuns, loadEnv, markApplyStarted, open, recentApplies, runActiveInDb, setStatus, type Status } from './db.ts';
import { isRunning as inProcess, loadCriteria, runScan } from './run.ts';
import { HOSTED, LOG_PATH, MAX_INTERVAL, MIN_INTERVAL, TICK_MINUTES, cronInstalled, loadSettings, loadState, nextDueAt, saveSettings, syncCron } from './auto-config.ts';
import { emailNewJobs, sendTestEmail } from './auto.ts';
import { smtpConfigured } from './mailer.ts';

loadEnv();
const isRunning = async () => inProcess() || (await runActiveInDb());

const PORT = Number(process.env.PORT ?? 4321);
const HOST = process.env.HOST ?? '127.0.0.1'; // local only — the DB holds your application notes

/**
 * Applicant details for the browser extension. Locally: config/profile.json (re-read on every request, so edits apply instantly).
 * Hosted: uploaded to the database with `npm run push-profile` (profile.json and the resume are never committed).
 */
async function loadProfile(): Promise<Record<string, any> | null> {
  const file = resolve(ROOT, 'config/profile.json');
  const p = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : await kvGet<Record<string, any>>('profile');
  if (!p) return null;
  delete p._help;
  return p;
}

/** Resume bytes + file name: from resumePath locally, else the copy uploaded by `npm run push-profile`. */
async function loadResume(p: Record<string, any>): Promise<{ name: string; data: Buffer } | null> {
  if (p.resumePath && existsSync(p.resumePath)) return { name: basename(p.resumePath), data: readFileSync(p.resumePath) };
  const r = await kvGet<{ name: string; base64: string }>('resume');
  return r ? { name: r.name, data: Buffer.from(r.base64, 'base64') } : null;
}

function send(res: ServerResponse, code: number, body: unknown, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : (body as string));
}

async function readBody(req: IncomingMessage): Promise<any> {
  const pre = (req as any).body; // some hosts pre-parse the body
  if (pre !== undefined) return typeof pre === 'string' ? JSON.parse(pre || '{}') : pre;
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 100_000) throw new Error('body too large'); }
  return raw ? JSON.parse(raw) : {};
}

/**
 * Is this request allowed to see personal data and make changes?
 * Locally: the custom header (browsers can't add it cross-site without a CORS preflight we never approve).
 * Hosted: the password (JOB_RADAR_PASSWORD) in the X-Job-Radar-Key header.
 */
function isTrusted(req: IncomingMessage): boolean {
  if (!HOSTED) return req.headers['x-job-radar'] === '1';
  const want = process.env.JOB_RADAR_PASSWORD ?? '';
  const got = String(req.headers['x-job-radar-key'] ?? '');
  if (!want || !got) return false;
  const a = Buffer.from(want), b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Hosted "Scan now": start the GitHub Actions scan workflow (Vercel functions can't run a 10-minute scan). */
async function dispatchScan(mode: 'scan' | 'auto' | 'daily' | 'chain'): Promise<void> {
  const { GITHUB_TOKEN, GITHUB_REPO } = process.env;
  const missing = [!GITHUB_TOKEN && 'GITHUB_TOKEN', !GITHUB_REPO && 'GITHUB_REPO'].filter(Boolean);
  if (missing.length) throw new Error(`${missing.join(' and ')} not set on Vercel (Settings → Environment Variables), so Scan now can't start the GitHub Actions scan. The daily 08:00 IST scan still runs.`);
  const r = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/scan.yml/dispatches`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'job-radar' },
    body: JSON.stringify({ ref: 'main', inputs: { mode } }),
  });
  if (!r.ok) throw new Error(`GitHub: HTTP ${r.status} ${await r.text()}`);
}

/**
 * The every-30-minutes scan is a loop of GitHub runs (each starts the next). If it ever breaks
 * (GitHub outage, failed hand-off) this restarts it. Checked at most every 10 minutes, on dashboard
 * visits and by the daily Vercel cron; only restarts when "Auto scan & email" is on.
 */
async function ensureLoop(force = false): Promise<string> {
  const { GITHUB_TOKEN, GITHUB_REPO } = process.env;
  if (!HOSTED || !GITHUB_TOKEN || !GITHUB_REPO) return 'skipped: not hosted';
  if (!(await loadSettings()).enabled) return 'skipped: auto scan is off';
  const last = Number(await kvGet('loop.checkedAt')) || 0;
  if (!force && Date.now() - last < 10 * 60_000) return 'skipped: checked recently';
  await kvSet('loop.checkedAt', String(Date.now()));
  const r = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/scan.yml/runs?per_page=20`, {
    headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'job-radar' },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) return `GitHub: HTTP ${r.status}`;
  const { workflow_runs = [] } = (await r.json()) as { workflow_runs?: { display_title: string; status: string }[] };
  if (workflow_runs.some((w) => w.display_title === 'scan (loop)' && w.status !== 'completed')) return 'loop alive';
  await dispatchScan('chain');
  return 'loop restarted';
}

/** Public view of a job when hosted and locked: no notes, and your statuses aren't shown. */
function publicJob(j: any) {
  return { ...j, status: 'new', notes: '', status_at: null, apply_started_at: null };
}

/** Pre-built "last 24h" searches for boards we can't scrape (Naukri needs captcha; LinkedIn posts need login). */
function quickLinks() {
  const c = loadCriteria();
  const exp = c.profile.yearsOfExperience;
  const enc = encodeURIComponent;
  return [
    { label: 'Naukri · Full stack · Ahmedabad · 1 day', url: `https://www.naukri.com/full-stack-developer-jobs-in-ahmedabad?k=${enc('full stack developer')}&l=ahmedabad&experience=${exp}&jobAge=1` },
    { label: 'Naukri · Full stack · Remote · 1 day', url: `https://www.naukri.com/full-stack-developer-jobs?k=${enc('full stack developer')}&experience=${exp}&jobAge=1&wfhType=2` },
    { label: 'Naukri · React / Next.js · Ahmedabad · 1 day', url: `https://www.naukri.com/react-js-developer-jobs-in-ahmedabad?k=${enc('react js, next js')}&l=ahmedabad&experience=${exp}&jobAge=1` },
    { label: 'Naukri · MERN · India · 1 day', url: `https://www.naukri.com/mern-stack-developer-jobs?k=${enc('mern stack developer')}&experience=${exp}&jobAge=1` },
    { label: 'LinkedIn posts · "hiring full stack" · 24h', url: `https://www.linkedin.com/search/results/content/?keywords=${enc('hiring full stack developer')}&datePosted=%22past-24h%22&sortBy=%22date_posted%22` },
    { label: 'LinkedIn posts · "hiring react next.js" · 24h', url: `https://www.linkedin.com/search/results/content/?keywords=${enc('hiring react next.js developer')}&datePosted=%22past-24h%22&sortBy=%22date_posted%22` },
    { label: 'LinkedIn posts · Ahmedabad full stack · 24h', url: `https://www.linkedin.com/search/results/content/?keywords=${enc('hiring full stack developer ahmedabad')}&datePosted=%22past-24h%22&sortBy=%22date_posted%22` },
    { label: 'Instahyre · React / Node', url: 'https://www.instahyre.com/search-jobs/?skills=react,node.js' },
    { label: 'Wellfound · Full stack · India', url: 'https://wellfound.com/role/l/full-stack-engineer/india' },
    { label: 'Indeed · Full stack · Ahmedabad · 1 day', url: `https://in.indeed.com/jobs?q=${enc('full stack developer')}&l=Ahmedabad&fromage=1` },
  ];
}

/** Everything the "Auto scan & email" panel shows. */
async function autoStatus() {
  const settings = await loadSettings();
  const state = await loadState();
  return { settings, state, nextDueAt: nextDueAt(settings, state), cronInstalled: cronInstalled(), smtpConfigured: smtpConfigured(), hosted: HOSTED,
    limits: { min: MIN_INTERVAL, max: MAX_INTERVAL, tick: TICK_MINUTES } };
}

export async function handler(req: IncomingMessage, res: ServerResponse) {
  // Locally, only answer requests addressed to localhost (blocks DNS-rebinding pages from reading your profile).
  if (!HOSTED && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '')) return send(res, 403, { error: 'bad host' });
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const trusted = isTrusted(req);
  const deny = () => send(res, HOSTED ? 401 : 403, { error: HOSTED ? 'password required' : 'missing header' });
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, readFileSync(resolve(ROOT, 'public/index.html'), 'utf8'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/api/session') {
      return send(res, 200, { hosted: HOSTED, unlocked: trusted, passwordSet: !HOSTED || !!process.env.JOB_RADAR_PASSWORD });
    }
    if (req.method === 'GET' && url.pathname === '/api/cron/watchdog') {
      // Vercel's daily cron (also safe for anyone to call: it only restarts the loop if it has stopped)
      return send(res, 200, { result: await ensureLoop(true).catch((e) => `error: ${(e as Error).message}`) });
    }
    if (req.method === 'GET' && url.pathname === '/api/jobs') {
      await ensureLoop().catch((e) => console.error('loop check failed', e));
      const c = loadCriteria();
      let jobs = await listJobs();
      if (HOSTED && !trusted) jobs = jobs.filter((j) => j.status !== 'hidden').map(publicJob);
      // the public (locked) view doesn't show whose job search this is
      const profile = HOSTED && !trusted ? { ...c.profile, name: 'Job Radar' } : c.profile;
      return send(res, 200, { jobs, running: await isRunning(), freshWindowHours: c.freshWindowHours, profile });
    }
    if (req.method === 'GET' && url.pathname === '/api/runs') return send(res, 200, { runs: await listRuns(), running: await isRunning() });
    if (req.method === 'GET' && url.pathname === '/api/links') return send(res, 200, { links: quickLinks() });
    if (req.method === 'POST' && url.pathname === '/api/run') {
      if (!trusted) return deny(); // blocks cross-site form posts / strangers
      if (await isRunning()) return send(res, 202, { started: false, reason: 'a scan is already running' });
      // When "Auto scan & email" is on, a manual scan also emails the new jobs it finds.
      if (HOSTED) {
        await dispatchScan('daily');
        return send(res, 202, { started: true, queued: true });
      }
      runScan('dashboard')
        .then(async (summary) => {
          const s = await loadSettings();
          if (s.enabled && s.emailTo && smtpConfigured()) await emailNewJobs(summary);
        })
        .catch((e) => console.error('run failed', e));
      return send(res, 202, { started: true });
    }
    // ----- automatic scan + email (separate from the manual "Scan now" above)
    if (req.method === 'GET' && url.pathname === '/api/auto') {
      if (HOSTED && !trusted) return deny();
      return send(res, 200, await autoStatus());
    }
    if (req.method === 'POST' && url.pathname === '/api/auto') {
      if (!trusted) return deny();
      try {
        syncCron(await saveSettings(await readBody(req)));
      } catch (e) {
        return send(res, 400, { error: (e as Error).message, ...(await autoStatus()) });
      }
      return send(res, 200, await autoStatus());
    }
    if (req.method === 'POST' && url.pathname === '/api/auto/test-email') {
      if (!trusted) return deny();
      try {
        return send(res, 200, { ok: true, jobs: await sendTestEmail() });
      } catch (e) {
        return send(res, 502, { error: (e as Error).message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/auto/run') {
      if (!trusted) return deny();
      if (await isRunning()) return send(res, 202, { started: false, reason: 'a scan is already running' });
      if (HOSTED) {
        await dispatchScan('auto');
        return send(res, 202, { started: true, queued: true });
      }
      // own process, same as cron would run it, so it keeps going even if the dashboard restarts
      const out = openSync(LOG_PATH, 'a');
      spawn(process.execPath, ['--no-warnings', resolve(ROOT, 'src/auto.ts'), '--now'], { cwd: ROOT, detached: true, stdio: ['ignore', out, out] }).unref();
      return send(res, 202, { started: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/autofill') {
      if (!trusted) return deny();
      const p = await loadProfile();
      if (!p) return send(res, 404, { error: HOSTED ? 'no profile uploaded — run `npm run push-profile` on your Mac' : 'config/profile.json missing' });
      const { resumePath, ...profile } = p;
      const resume = await loadResume(p);
      return send(res, 200, { profile: { ...profile, resumeName: resume?.name ?? null }, recent: await recentApplies() });
    }
    if (req.method === 'GET' && url.pathname === '/api/resume') {
      if (!trusted) return deny();
      const p = await loadProfile();
      const resume = p && (await loadResume(p));
      if (!resume) return send(res, 404, { error: 'resume not found — set resumePath in config/profile.json (and run `npm run push-profile` for the hosted site)' });
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store', 'X-Filename': encodeURIComponent(resume.name) });
      return res.end(resume.data);
    }
    const a = /^\/api\/jobs\/(.+)\/apply$/.exec(url.pathname);
    if (req.method === 'POST' && a) {
      if (!trusted) return deny();
      const r = await markApplyStarted(decodeURIComponent(a[1]));
      return send(res, r ? 200 : 404, r ?? { error: 'not found' });
    }
    const m = /^\/api\/jobs\/(.+)\/status$/.exec(url.pathname);
    if (req.method === 'POST' && m) {
      if (!trusted) return deny();
      const body = await readBody(req);
      if (!STATUSES.includes(body.status)) return send(res, 400, { error: 'bad status' });
      const ok = await setStatus(decodeURIComponent(m[1]), body.status as Status, typeof body.notes === 'string' ? body.notes.slice(0, 2000) : undefined);
      return send(res, ok ? 200 : 404, { ok });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: (e as Error).message });
  }
}

export default handler;

if (!process.env.VERCEL && import.meta.url === `file://${process.argv[1]}`) {
  await open();
  createServer(handler).listen(PORT, HOST, () => console.log(`Job Radar dashboard → http://localhost:${PORT}`));
}
