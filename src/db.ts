import { neon, type FullQueryResults, type NeonQueryFunction } from '@neondatabase/serverless';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ScoredJob } from './types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
/** Project root: src/.. when run from source; the function folder itself in the Vercel bundle (config/ is copied next to it). */
export const ROOT = existsSync(resolve(HERE, 'config/criteria.json')) ? HERE : resolve(HERE, '..');

let envLoaded = false;
/** Load .env from the project root (never overrides variables already set, e.g. on Vercel / GitHub Actions). */
export function loadEnv() {
  if (envLoaded) return;
  envLoaded = true;
  const file = resolve(ROOT, '.env');
  if (existsSync(file)) process.loadEnvFile(file);
}

export const STATUSES = ['new', 'saved', 'applied', 'interview', 'rejected', 'hidden'] as const;
export type Status = (typeof STATUSES)[number];

type Sql = NeonQueryFunction<false, true>;
type Stmt = { sql: string; args?: unknown[] };
let ready: Promise<Sql> | null = null;

/** SQL is written with `?` placeholders; Postgres wants $1, $2, … (no query here contains a literal "?"). */
const pg = (sql: string) => {
  let i = 0;
  return sql.replace(/\?/g, () => '$' + ++i);
};

/**
 * Neon Postgres (DATABASE_URL), shared by your Mac, GitHub Actions and the Vercel dashboard.
 * Uses Neon's HTTP driver: no sockets to keep open, works the same in serverless functions. Tables are created on first use.
 */
export function open(): Promise<Sql> {
  ready ??= (async () => {
    loadEnv();
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is not set: add your Neon connection string to .env (or the Vercel / GitHub secrets)');
    const sql = neon(url, { fullResults: true });
    await sql.transaction([
      sql.query(`CREATE TABLE IF NOT EXISTS jobs (
        id            TEXT PRIMARY KEY,
        source        TEXT NOT NULL,
        source_id     TEXT NOT NULL,
        dedupe_key    TEXT NOT NULL,
        title         TEXT NOT NULL,
        company       TEXT NOT NULL,
        location      TEXT,
        url           TEXT NOT NULL,
        posted_at     TEXT,
        posted_approx INTEGER DEFAULT 0,
        first_seen_at TEXT NOT NULL,
        last_seen_at  TEXT NOT NULL,
        description   TEXT,
        industry      TEXT,
        exp_min       INTEGER,
        exp_max       INTEGER,
        skills        TEXT,
        remote        INTEGER DEFAULT 0,
        score         INTEGER NOT NULL,
        tier          TEXT NOT NULL,
        loc_bucket    TEXT NOT NULL,
        company_type  TEXT NOT NULL,
        stack_hits    TEXT,
        reasons       TEXT,
        also_on       TEXT,
        status        TEXT NOT NULL DEFAULT 'new',
        notes         TEXT DEFAULT '',
        status_at     TEXT,
        apply_type    TEXT,
        apply_url     TEXT,
        apply_started_at TEXT
      )`),
      sql.query('CREATE INDEX IF NOT EXISTS jobs_posted ON jobs(posted_at)'),
      sql.query('CREATE INDEX IF NOT EXISTS jobs_dedupe ON jobs(dedupe_key)'),
      sql.query(`CREATE TABLE IF NOT EXISTS detail_cache (
        id            TEXT PRIMARY KEY,
        description   TEXT,
        industry      TEXT,
        posted_at     TEXT,
        posted_approx INTEGER DEFAULT 0,
        apply_type    TEXT,
        fetched_at    TEXT NOT NULL
      )`),
      sql.query(`CREATE TABLE IF NOT EXISTS runs (
        id          SERIAL PRIMARY KEY,
        started_at  TEXT NOT NULL,
        finished_at TEXT,
        trigger     TEXT,
        scanned     INTEGER DEFAULT 0,
        matched     INTEGER DEFAULT 0,
        new_jobs    INTEGER DEFAULT 0,
        new_tier_a  INTEGER DEFAULT 0,
        per_source  TEXT,
        errors      TEXT,
        log         TEXT
      )`),
      sql.query('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)'),
    ]);
    return sql;
  })();
  ready.catch(() => { ready = null; }); // retry on the next call after a failed connect
  return ready;
}

/** Run one statement; rows come back as plain objects. */
async function q(sql: string, args: unknown[] = []): Promise<any[]> {
  return ((await (await open()).query(pg(sql), args)) as FullQueryResults<false>).rows;
}
async function run(sql: string, args: unknown[] = []): Promise<{ changes: number }> {
  const r = (await (await open()).query(pg(sql), args)) as FullQueryResults<false>;
  return { changes: r.rowCount ?? 0 };
}
async function batch(stmts: Stmt[]) {
  if (!stmts.length) return;
  const sql = await open();
  await sql.transaction(stmts.map((s) => sql.query(pg(s.sql), s.args ?? [])));
}

// ----- small key/value store (auto-scan settings & state, profile, resume) --------------------------------

export async function kvGet<T>(k: string): Promise<T | undefined> {
  const r = await q('SELECT v FROM kv WHERE k = ?', [k]);
  return r.length ? (JSON.parse(r[0].v as string) as T) : undefined;
}
export async function kvSet(k: string, v: unknown) {
  await run('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', [k, JSON.stringify(v)]);
}

/** Previously fetched job details (matched or not), so a re-run can skip the slow detail fetch. */
export async function storedDetails(): Promise<Map<string, { description: string; industry: string | null; posted_at: string | null; posted_approx: number; apply_type: string | null }>> {
  await run(`DELETE FROM detail_cache WHERE fetched_at < ?`, [new Date(Date.now() - 14 * 86400_000).toISOString()]);
  const rows = await q(`SELECT id, description, industry, posted_at, posted_approx, apply_type FROM detail_cache
    UNION ALL SELECT id, description, industry, posted_at, posted_approx, apply_type FROM jobs WHERE description IS NOT NULL AND description != ''`);
  return new Map(rows.map((r) => [r.id, r]));
}

export async function cacheDetail(id: string, j: { description?: string; industry?: string; postedAt: string | null; postedApprox?: boolean; applyType?: string }) {
  await run(`INSERT INTO detail_cache (id, description, industry, posted_at, posted_approx, apply_type, fetched_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT (id) DO UPDATE SET description = excluded.description, industry = excluded.industry, posted_at = excluded.posted_at,
      posted_approx = excluded.posted_approx, apply_type = excluded.apply_type, fetched_at = excluded.fetched_at`,
    [id, j.description ?? '', j.industry ?? null, j.postedAt, j.postedApprox ? 1 : 0, j.applyType ?? null, new Date().toISOString()]);
}

/** When each stored job was first found (id → ms), so re-scoring keeps the freshness bonus it earned then. */
export async function firstSeenTimes(): Promise<Map<string, number>> {
  const rows = await q('SELECT id, first_seen_at FROM jobs');
  return new Map(rows.map((r) => [r.id, Date.parse(r.first_seen_at)]));
}

/** Drop untouched jobs that no longer pass the (possibly edited) criteria. Saved/applied/etc. are kept. */
export async function pruneRejected(ids: string[]): Promise<number> {
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
  let n = (await run(`DELETE FROM jobs WHERE status = 'new' AND last_seen_at < ?`, [weekAgo])).changes;
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    n += (await run(`DELETE FROM jobs WHERE status = 'new' AND id IN (${chunk.map(() => '?').join(',')})`, chunk)).changes;
  }
  return n;
}

/**
 * Insert or refresh many jobs. Keeps user-owned fields (status, notes, first_seen_at).
 * Returns the ids that are brand new (by id and by cross-source dedupe key).
 * Reads everything it needs in two queries and writes in one batch, so it stays fast against a remote database.
 */
export async function upsertJobs(jobs: ScoredJob[], now: string): Promise<Set<string>> {
  const existing = new Map((await q('SELECT id, dedupe_key, also_on FROM jobs')).map((r) => [r.id as string, r]));
  const byKey = new Map<string, any>();
  for (const r of existing.values()) if (!byKey.has(r.dedupe_key)) byKey.set(r.dedupe_key, r);
  const stmts: Stmt[] = [];
  const fresh = new Set<string>();
  for (const j of jobs) {
    if (existing.has(j.id)) {
      stmts.push({ sql: `UPDATE jobs SET title=?, company=?, location=?, url=?, posted_at=COALESCE(?, posted_at), posted_approx=?, last_seen_at=?,
        description=COALESCE(?, description), industry=COALESCE(?, industry), exp_min=?, exp_max=?, skills=?, remote=?, score=?, tier=?,
        loc_bucket=?, company_type=?, stack_hits=?, reasons=?, dedupe_key=?, apply_type=COALESCE(?, apply_type), apply_url=COALESCE(?, apply_url) WHERE id=?`, args: [
        j.title, j.company, j.location, j.url, j.postedAt, j.postedApprox ? 1 : 0, now,
        j.description ?? null, j.industry ?? null, j.expMin ?? null, j.expMax ?? null, JSON.stringify(j.skills ?? []), j.remote ? 1 : 0,
        j.score, j.tier, j.locBucket, j.companyType, JSON.stringify(j.stackHits), JSON.stringify(j.reasons), j.dedupeKey,
        j.applyType ?? null, j.applyUrl ?? null, j.id,
      ] });
      continue;
    }
    // Same role already stored from another board? Record the extra source instead of duplicating.
    const dup = byKey.get(j.dedupeKey);
    if (dup && dup.id !== j.id) {
      const also = new Set<string>(JSON.parse(dup.also_on || '[]'));
      also.add(JSON.stringify({ source: j.source, url: j.url }));
      dup.also_on = JSON.stringify([...also]);
      stmts.push({ sql: 'UPDATE jobs SET also_on=?, last_seen_at=? WHERE id=?', args: [dup.also_on, now, dup.id] });
      continue;
    }
    stmts.push({ sql: `INSERT INTO jobs (id, source, source_id, dedupe_key, title, company, location, url, posted_at, posted_approx, first_seen_at,
      last_seen_at, description, industry, exp_min, exp_max, skills, remote, score, tier, loc_bucket, company_type, stack_hits, reasons, also_on,
      apply_type, apply_url)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [
      j.id, j.source, j.sourceId, j.dedupeKey, j.title, j.company, j.location, j.url, j.postedAt, j.postedApprox ? 1 : 0, now, now,
      j.description ?? null, j.industry ?? null, j.expMin ?? null, j.expMax ?? null, JSON.stringify(j.skills ?? []), j.remote ? 1 : 0,
      j.score, j.tier, j.locBucket, j.companyType, JSON.stringify(j.stackHits), JSON.stringify(j.reasons), '[]',
      j.applyType ?? null, j.applyUrl ?? null,
    ] });
    const row = { id: j.id, dedupe_key: j.dedupeKey, also_on: '[]' };
    existing.set(j.id, row);
    byKey.set(j.dedupeKey, row);
    fresh.add(j.id);
  }
  for (let i = 0; i < stmts.length; i += 200) await batch(stmts.slice(i, i + 200));
  return fresh;
}

export async function listJobs(): Promise<any[]> {
  const rows = await q(`SELECT id, source, title, company, location, url, posted_at, posted_approx, first_seen_at, industry, exp_min, exp_max,
    skills, remote, score, tier, loc_bucket, company_type, stack_hits, reasons, also_on, status, notes, status_at,
    apply_type, apply_url, apply_started_at,
    substr(description, 1, 1500) AS snippet FROM jobs ORDER BY score DESC, posted_at DESC`);
  return rows.map((r) => ({
    ...r,
    skills: JSON.parse(r.skills || '[]'),
    stack_hits: JSON.parse(r.stack_hits || '[]'),
    reasons: JSON.parse(r.reasons || '[]'),
    also_on: JSON.parse(r.also_on || '[]').map((s: string) => JSON.parse(s)),
  }));
}

export async function setStatus(id: string, status: Status, notes?: string): Promise<boolean> {
  const res = await run(`UPDATE jobs SET status = ?, notes = COALESCE(?, notes), status_at = ? WHERE id = ?`, [status, notes ?? null, new Date().toISOString(), id]);
  return res.changes > 0;
}

/** Remember that the user clicked Apply, so the browser extension knows which job a form belongs to. */
export async function markApplyStarted(id: string): Promise<{ url: string } | null> {
  const [row] = await q('SELECT url, apply_url FROM jobs WHERE id = ?', [id]);
  if (!row) return null;
  await run('UPDATE jobs SET apply_started_at = ? WHERE id = ?', [new Date().toISOString(), id]);
  return { url: row.apply_url || row.url };
}

/** Jobs the user clicked Apply on recently (newest first) — candidates for the form being filled. */
export async function recentApplies(hours = 6): Promise<any[]> {
  const since = new Date(Date.now() - hours * 3600_000).toISOString();
  return q(`SELECT id, source, title, company, location, loc_bucket, url, apply_url, apply_type, apply_started_at, status
    FROM jobs WHERE apply_started_at > ? ORDER BY apply_started_at DESC LIMIT 10`, [since]);
}

/** Jobs first seen after `since` in the given statuses/tiers (used by the email digest). */
export async function jobsQuery(sql: string, args: unknown[]): Promise<any[]> {
  return q(sql, args);
}

export async function startRun(trigger: string): Promise<number> {
  return Number((await q('INSERT INTO runs (started_at, trigger) VALUES (?, ?) RETURNING id', [new Date().toISOString(), trigger]))[0].id);
}

export async function finishRun(id: number, f: { scanned: number; matched: number; newJobs: number; newTierA: number; perSource: object; errors: string[]; log: string[] }) {
  await run(`UPDATE runs SET finished_at=?, scanned=?, matched=?, new_jobs=?, new_tier_a=?, per_source=?, errors=?, log=? WHERE id=?`,
    [new Date().toISOString(), f.scanned, f.matched, f.newJobs, f.newTierA, JSON.stringify(f.perSource), JSON.stringify(f.errors.slice(0, 200)), f.log.join('\n'), id]);
}

/** True when any process (Mac, GitHub Actions, server) has a scan in progress. Runs older than 30 min are treated as crashed. */
export async function runActiveInDb(): Promise<boolean> {
  const since = new Date(Date.now() - 30 * 60_000).toISOString();
  return (await q('SELECT 1 FROM runs WHERE finished_at IS NULL AND started_at > ? LIMIT 1', [since])).length > 0;
}

export async function listRuns(limit = 15): Promise<any[]> {
  return (await q('SELECT * FROM runs ORDER BY id DESC LIMIT ?', [limit])).map((r) => ({
    ...r,
    per_source: JSON.parse(r.per_source || '{}'),
    errors: JSON.parse(r.errors || '[]'),
  }));
}
