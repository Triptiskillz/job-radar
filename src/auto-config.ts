// Settings, state and crontab management for the automatic scan + email feature.
// Settings and state live in the database (kv table), so the Mac, GitHub Actions and the Vercel dashboard all see the same values.
// Kept separate from the manual scan: nothing here changes how `npm run scan` or the dashboard's "Scan now" work.
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, kvGet, kvSet } from './db.ts';
import type { Tier } from './types.ts';

export const LOG_PATH = resolve(ROOT, 'data/auto.log');

/** Hosted on Vercel: the scan runs every 30 minutes on GitHub Actions (.github/workflows/scan.yml) instead of a local crontab. */
export const HOSTED = !!process.env.VERCEL;

/** How often cron wakes up to check whether a scan is due. The real interval is `intervalMinutes`. */
export const TICK_MINUTES = 5;
export const MIN_INTERVAL = 15;
export const MAX_INTERVAL = 24 * 60;
const CRON_MARK = '# job-radar-auto';

export interface AutoSettings {
  enabled: boolean;
  /** Start a scan when the last automatic scan began at least this many minutes ago (local crontab only). */
  intervalMinutes: number;
  emailTo: string;
  /** Send an email even when nothing new was found. */
  emailWhenEmpty: boolean;
  /** Tiers to include in the email (the dashboard's default view is A + B). */
  tiers: Tier[];
  /** Only email jobs posted within this many hours (like the dashboard's "Last 24h" filter). 0 = any age. */
  postedWithinHours: number;
}

export interface AutoState {
  lastAutoStartedAt?: string;
  lastAutoFinishedAt?: string;
  lastResult?: string;
  lastError?: string;
  /** Jobs first seen after this moment go into the next email. */
  lastEmailAt?: string;
  lastEmailJobs?: number;
  lastEmailError?: string;
}

const DEFAULTS: AutoSettings = { enabled: false, intervalMinutes: 60, emailTo: '', emailWhenEmpty: false, tiers: ['A', 'B'], postedWithinHours: 24 };

export async function loadSettings(): Promise<AutoSettings> {
  return { ...DEFAULTS, ...((await kvGet<Partial<AutoSettings>>('auto.settings')) ?? {}) };
}

/** Validate a partial update from the dashboard and save it. Throws with a readable message on bad input. */
export async function saveSettings(patch: Partial<AutoSettings>): Promise<AutoSettings> {
  const s = { ...(await loadSettings()) };
  if (patch.enabled !== undefined) s.enabled = !!patch.enabled;
  if (patch.intervalMinutes !== undefined) {
    const n = Math.round(Number(patch.intervalMinutes));
    if (!Number.isFinite(n) || n < MIN_INTERVAL || n > MAX_INTERVAL) throw new Error(`Interval must be ${MIN_INTERVAL}–${MAX_INTERVAL} minutes`);
    s.intervalMinutes = n;
  }
  if (patch.emailTo !== undefined) {
    const e = String(patch.emailTo).trim();
    if (!/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(e)) throw new Error('Enter a valid email address');
    s.emailTo = e;
  }
  if (patch.emailWhenEmpty !== undefined) s.emailWhenEmpty = !!patch.emailWhenEmpty;
  if (patch.tiers !== undefined) {
    const t = (Array.isArray(patch.tiers) ? patch.tiers : []).filter((x): x is Tier => ['A', 'B', 'C'].includes(x));
    if (!t.length) throw new Error('Pick at least one tier');
    s.tiers = [...new Set(t)].sort();
  }
  if (patch.postedWithinHours !== undefined) {
    const h = Math.round(Number(patch.postedWithinHours));
    if (!Number.isFinite(h) || h < 0 || h > 168) throw new Error('Posted-within must be 0 (any) to 168 hours');
    s.postedWithinHours = h;
  }
  if (s.enabled && !s.emailTo) throw new Error('Set the email address before turning auto-scan on');
  await kvSet('auto.settings', s);
  return s;
}

export async function loadState(): Promise<AutoState> {
  return (await kvGet<AutoState>('auto.state')) ?? {};
}

export async function updateState(patch: Partial<AutoState>): Promise<AutoState> {
  const s = { ...(await loadState()), ...patch };
  await kvSet('auto.state', s);
  return s;
}

/** When the next automatic scan becomes due (null = due now / never ran). */
export function nextDueAt(settings: AutoSettings, state: AutoState): string | null {
  if (HOSTED) {
    // GitHub Actions runs every 30 minutes, at :07 and :37
    const step = 30 * 60_000, offset = 7 * 60_000;
    return new Date(Math.ceil((Date.now() + 1 - offset) / step) * step + offset).toISOString();
  }
  if (!state.lastAutoStartedAt) return null;
  return new Date(Date.parse(state.lastAutoStartedAt) + settings.intervalMinutes * 60_000).toISOString();
}

// ----- crontab (local machine only) ------------------------------------------------------------------

function readCrontab(): string {
  try { return execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } // exit 1 = no crontab yet
}

function writeCrontab(content: string) {
  execFileSync('crontab', ['-'], { input: content.replace(/\n*$/, '\n') });
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function cronLine(): string {
  return `*/${TICK_MINUTES} * * * * cd ${q(ROOT)} && ${q(process.execPath)} --no-warnings src/auto.ts >> ${q(LOG_PATH)} 2>&1 ${CRON_MARK}`;
}

export function cronInstalled(): boolean {
  if (HOSTED) return true; // the GitHub Actions schedule is always on
  return readCrontab().split('\n').some((l) => l.includes(CRON_MARK));
}

/** Add (or refresh) our crontab line. Other crontab entries are left untouched. */
export function installCron() {
  const others = readCrontab().split('\n').filter((l) => l.trim() && !l.includes(CRON_MARK));
  writeCrontab([...others, cronLine()].join('\n'));
}

export function uninstallCron() {
  const lines = readCrontab().split('\n');
  if (!lines.some((l) => l.includes(CRON_MARK))) return;
  const others = lines.filter((l) => l.trim() && !l.includes(CRON_MARK));
  if (others.length) writeCrontab(others.join('\n'));
  else execFileSync('crontab', ['-r'], { stdio: 'ignore' });
}

/** Make crontab match the `enabled` setting (no-op when hosted). */
export function syncCron(settings: AutoSettings) {
  if (HOSTED) return;
  if (settings.enabled) installCron();
  else uninstallCron();
}
