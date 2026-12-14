// Automatic scan + email. Cron runs this every few minutes (see auto-config.ts); it only scans when one is due:
//   - auto-scan is turned on (dashboard → "Auto scan & email"), and
//   - the last automatic scan started at least `intervalMinutes` ago (or there has never been one), and
//   - no other scan is running, and the internet is reachable (e.g. right after boot / wake from sleep).
// Then it runs the normal scan and emails every job first seen since the last email.
//
//   node src/auto.ts               cron tick (does nothing unless a scan is due)
//   node src/auto.ts --now         scan + email right away, ignoring the interval
//   node src/auto.ts --test-email  email the last 24h of jobs without scanning (doesn't affect the next email)
//   node src/auto.ts --daily       GitHub Actions' daily run: always scan, then email only if auto-scan & email is turned on
import { runActiveInDb } from './db.ts';
import { runScan, type RunSummary } from './run.ts';
import { loadSettings, loadState, updateState } from './auto-config.ts';
import { buildDigest, jobsSince } from './digest.ts';
import { sendMail } from './mailer.ts';

const log = (m: string) => console.log(`[${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })}] ${m}`);

async function online(): Promise<boolean> {
  try {
    await fetch('https://www.linkedin.com/robots.txt', { method: 'HEAD', signal: AbortSignal.timeout(8000) });
    return true;
  } catch {
    return false;
  }
}

/** Email jobs first seen since the last email. Only advances the "last email" mark when the send succeeds. */
export async function emailNewJobs(summary?: RunSummary): Promise<number | null> {
  const settings = await loadSettings();
  const state = await loadState();
  const now = new Date().toISOString();
  const since = state.lastEmailAt ?? new Date(Date.now() - 24 * 3600_000).toISOString();
  const jobs = await jobsSince(since, settings.tiers, settings.postedWithinHours);
  if (!jobs.length && !settings.emailWhenEmpty) {
    log('no new jobs since last email — not sending');
    await updateState({ lastEmailAt: now, lastEmailJobs: 0, lastEmailError: undefined });
    return null;
  }
  try {
    await sendMail(settings.emailTo, buildDigest(jobs, { since, postedWithinHours: settings.postedWithinHours, summary }));
    await updateState({ lastEmailAt: now, lastEmailJobs: jobs.length, lastEmailError: undefined });
    log(`emailed ${jobs.length} job(s)`); // no address: scan logs are public on a public repo
    return jobs.length;
  } catch (e) {
    await updateState({ lastEmailError: `${now}: ${(e as Error).message}` });
    throw e;
  }
}

export async function sendTestEmail(): Promise<number> {
  const settings = await loadSettings();
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const jobs = await jobsSince(since, settings.tiers, settings.postedWithinHours);
  await sendMail(settings.emailTo, buildDigest(jobs, { since, postedWithinHours: settings.postedWithinHours, test: true }));
  return jobs.length;
}

async function autoRun(mode: 'tick' | 'now' | 'daily') {
  const settings = await loadSettings();
  const state = await loadState();
  const force = mode !== 'tick';
  if (!force) {
    if (!settings.enabled) return;
    const last = state.lastAutoStartedAt ? Date.parse(state.lastAutoStartedAt) : 0;
    if (Date.now() - last < settings.intervalMinutes * 60_000) return; // not due — stay silent so the log stays short
  }
  if (await runActiveInDb()) return log('a scan is already running — will check again on the next tick');
  if (!(await online())) return log('offline — will retry on the next tick');

  await updateState({ lastAutoStartedAt: new Date().toISOString() });
  log(`auto scan started (${mode})`);
  let summary: RunSummary;
  try {
    summary = await runScan(mode === 'daily' ? 'scheduled' : 'auto');
  } catch (e) {
    await updateState({ lastAutoFinishedAt: new Date().toISOString(), lastError: (e as Error).message });
    throw e;
  }
  await updateState({
    lastAutoFinishedAt: new Date().toISOString(),
    lastResult: `${summary.matched} matched · ${summary.newJobs} new (${summary.newTierA} A)`,
    lastError: undefined,
  });
  log(`scan done: ${summary.scanned} scanned, ${summary.matched} matched, ${summary.newJobs} new`);
  if (mode === 'daily' && !(settings.enabled && settings.emailTo)) return log('email is off — not sending');
  await emailNewJobs(summary);
}

if (!process.env.VERCEL && import.meta.url === `file://${process.argv[1]}`) {
  const task = process.argv.includes('--test-email')
    ? sendTestEmail().then((n) => log(`test email sent (${n} jobs from the last 24h)`))
    : autoRun(process.argv.includes('--daily') ? 'daily' : process.argv.includes('--now') ? 'now' : 'tick');
  task.then(() => process.exit(0), (e) => { log(`failed: ${(e as Error).stack ?? e}`); process.exit(1); });
}
