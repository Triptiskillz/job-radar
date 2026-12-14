import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { ROOT, cacheDetail, finishRun, firstSeenTimes, open, pruneRejected, startRun, storedDetails, upsertJobs } from './db.ts';
import type { ScoredJob } from './types.ts';
import { scoreJob } from './score.ts';
import { sleep } from './http.ts';
import { linkedin, enrichLinkedin } from './sources/linkedin.ts';
import { foundit } from './sources/foundit.ts';
import { hirist } from './sources/hirist.ts';
import { himalayas } from './sources/himalayas.ts';
import { ats } from './sources/ats.ts';
import type { Criteria, RawJob, SourceContext } from './types.ts';

/** Merge private overrides into the shared criteria: objects merge key by key, everything else (arrays too) replaces. */
function merge(base: any, over: any): any {
  if (!over || typeof over !== 'object' || Array.isArray(over) || typeof base !== 'object' || Array.isArray(base)) return over ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = merge(base[k], v);
  return out;
}

/**
 * config/criteria.json (committed, nothing personal) + private overrides such as your name and current employer:
 * config/criteria.local.json on your Mac (gitignored), or the JOB_RADAR_CRITERIA env var / secret (JSON) on GitHub and Vercel.
 */
export function loadCriteria(): Criteria {
  let c = JSON.parse(readFileSync(resolve(ROOT, 'config/criteria.json'), 'utf8'));
  const local = resolve(ROOT, 'config/criteria.local.json');
  if (existsSync(local)) c = merge(c, JSON.parse(readFileSync(local, 'utf8')));
  if (process.env.JOB_RADAR_CRITERIA) c = merge(c, JSON.parse(process.env.JOB_RADAR_CRITERIA));
  return c as Criteria;
}

const pretty = (slug: string) => slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());

let running: Promise<RunSummary> | null = null;
export const isRunning = () => running !== null;

export interface RunSummary { runId: number; scanned: number; matched: number; newJobs: number; newTierA: number; topNew: string[]; errors: number }

/** Run a full scan. Concurrent calls share the in-flight run. */
export function runScan(trigger = 'manual'): Promise<RunSummary> {
  running ??= doRun(trigger).finally(() => { running = null; });
  return running;
}

async function doRun(trigger: string): Promise<RunSummary> {
  const criteria = loadCriteria();
  await open();
  const runId = await startRun(trigger);
  const logLines: string[] = [];
  const log = (m: string) => { const line = `[${new Date().toLocaleTimeString('en-IN', { hour12: false })}] ${m}`; logLines.push(line); console.log(line); };
  const errors: string[] = [];
  const stored = await storedDetails();
  const ctx: SourceContext = { criteria, knownIds: new Set(stored.keys()), log };
  const s = criteria.sources;
  const perSource: Record<string, { fetched: number; matched: number; errors: number }> = {};

  log(`run #${runId} started (${trigger})`);

  // 1. Fetch all sources in parallel (LinkedIn is internally throttled).
  const [li, fi, hi, hm, at] = await Promise.all([
    s.linkedin.enabled ? linkedin(ctx) : null,
    s.foundit.enabled ? foundit(ctx) : null,
    s.hirist.enabled ? hirist(ctx) : null,
    s.himalayas.enabled ? himalayas(ctx) : null,
    s.ats.enabled ? ats(ctx) : null,
  ].map((p) => Promise.resolve(p).catch((e) => { errors.push(String(e)); return null; })));

  const all: RawJob[] = [];
  const liIds = new Set((li?.jobs ?? []).map((j) => j.sourceId));
  for (const [name, res] of Object.entries({ linkedin: li, foundit: fi, hirist: hi, himalayas: hm, ats: at })) {
    if (!res) continue;
    errors.push(...res.errors.map((e) => `${name}: ${e}`));
    perSource[name] = { fetched: res.jobs.length, matched: 0, errors: res.errors.length };
  }
  all.push(...(li?.jobs ?? []));

  // 2. foundit often re-lists LinkedIn posts with its own (later) timestamp → convert to LinkedIn jobs and verify there.
  for (const j of (fi?.jobs ?? []) as any[]) {
    if (j.linkedinId) {
      if (liIds.has(j.linkedinId)) continue;
      liIds.add(j.linkedinId);
      // keep foundit's timestamp as an approximate fallback; the LinkedIn detail fetch replaces it with the real one
      all.push({ ...j, source: 'linkedin', sourceId: j.linkedinId, url: `https://www.linkedin.com/jobs/view/${j.linkedinId}`, postedApprox: true, applyType: undefined, applyUrl: undefined });
    } else {
      all.push(j);
    }
  }
  all.push(...(hi?.jobs ?? []), ...(hm?.jobs ?? []));
  for (const j of at?.jobs ?? []) all.push({ ...j, company: j.source === 'greenhouse' ? j.company : pretty(j.company) });

  // 3. Pre-score without descriptions to decide which LinkedIn jobs deserve a (slow, rate-limited) detail fetch.
  const candidates: Array<{ job: RawJob; pre: number }> = [];
  for (const j of all) {
    if (j.source !== 'linkedin') continue;
    const cached = stored.get(`linkedin:${j.sourceId}`);
    if (cached) {
      j.description = cached.description;
      j.industry ??= cached.industry ?? undefined;
      if (cached.posted_at) { j.postedAt = cached.posted_at; j.postedApprox = !!cached.posted_approx; }
      if (cached.apply_type) j.applyType = cached.apply_type as RawJob['applyType'];
      continue;
    }
    const pre = scoreJob({ ...j, postedAt: null }, criteria);
    // skip detail only for hard title/company/location rejections
    if (!pre.ok && /title|company|location/.test(pre.reason)) continue;
    candidates.push({ job: j, pre: pre.ok ? pre.job.score : 0 });
  }
  // best-looking first, so the detail budget is spent where it matters
  const toEnrich = candidates.sort((a, b) => b.pre - a.pre).map((c) => c.job);
  const limit = s.linkedin.detailFetchLimit;
  log(`linkedin: fetching details for ${Math.min(limit, toEnrich.length)} of ${toEnrich.length} candidates`);
  let enriched = 0;
  for (const j of toEnrich.slice(0, limit)) {
    try {
      await enrichLinkedin(j);
      await cacheDetail(`linkedin:${j.sourceId}`, j);
      enriched++;
    } catch (e) {
      // 404 = posting already taken down; not worth flagging as an error
      if (!/HTTP 404/.test((e as Error).message)) errors.push(`linkedin detail ${j.sourceId}: ${(e as Error).message}`);
    }
    await sleep(s.linkedin.delayMs);
  }
  log(`linkedin: enriched ${enriched}`);

  // 4. Score, filter, store.
  const now = new Date().toISOString();
  let matched = 0, newJobs = 0, newTierA = 0;
  const topNew: string[] = [];
  const rejectCounts: Record<string, number> = {};
  const rejectedIds: string[] = [];
  const firstSeen = await firstSeenTimes();
  const keep: ScoredJob[] = [];
  const scoredAt = Date.now();
  for (const j of all) {
    const r = scoreJob(j, criteria, scoredAt, firstSeen.get(`${j.source}:${j.sourceId}`) ?? scoredAt);
    if (!r.ok) {
      const k = r.reason.replace(/\(.*\)/, '').trim();
      rejectCounts[k] = (rejectCounts[k] ?? 0) + 1;
      rejectedIds.push(`${j.source}:${j.sourceId}`);
      continue;
    }
    matched++;
    const srcKey = ['greenhouse', 'lever', 'ashby'].includes(j.source) ? 'ats' : j.source;
    if (perSource[srcKey]) perSource[srcKey].matched++;
    keep.push(r.job);
  }
  const fresh = await upsertJobs(keep, now);
  for (const j of keep) {
    if (!fresh.has(j.id)) continue;
    newJobs++;
    if (j.tier === 'A') { newTierA++; topNew.push(`${j.title} — ${j.company}`); }
  }
  const pruned = await pruneRejected(rejectedIds);
  log(`scored: ${all.length} scanned, ${matched} matched, ${newJobs} new (${newTierA} tier A)${pruned ? `, pruned ${pruned} that no longer match` : ''}`);
  log(`rejections: ${Object.entries(rejectCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  if (errors.length) log(`${errors.length} errors (see dashboard → Runs)`);

  await finishRun(runId, { scanned: all.length, matched, newJobs, newTierA, perSource, errors, log: logLines });
  return { runId, scanned: all.length, matched, newJobs, newTierA, topNew, errors: errors.length };
}

function notify(sum: RunSummary) {
  const body = sum.newJobs
    ? `${sum.newJobs} new matches (${sum.newTierA} top-tier)\n${sum.topNew.slice(0, 4).join('\n')}`
    : 'No new matches this morning.';
  if (process.platform === 'darwin') {
    execFile('osascript', ['-e', `display notification ${JSON.stringify(body)} with title "Job Radar"`], () => {});
  } else {
    execFile('notify-send', ['-a', 'Job Radar', '-i', 'emblem-documents', 'Job Radar', body], () => {});
  }
}

// CLI entry: `node src/run.ts [--notify]`
if (!process.env.VERCEL && import.meta.url === `file://${process.argv[1]}`) {
  runScan(process.argv.includes('--scheduled') ? 'scheduled' : 'cli')
    .then((sum) => {
      console.log(JSON.stringify(sum, null, 2));
      if (process.argv.includes('--notify')) notify(sum);
    })
    .then(() => process.exit(0))
    .catch((e) => { console.error(e); process.exit(1); });
}
