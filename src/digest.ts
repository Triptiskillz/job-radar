// Builds the auto-scan email: the same fields as a dashboard job card, as an HTML table (plus a plain-text fallback).
import { jobsQuery } from './db.ts';
import type { Mail } from './mailer.ts';
import type { RunSummary } from './run.ts';
import type { Tier } from './types.ts';

const MAX_ROWS = 100;
const DASHBOARD = process.env.DASHBOARD_URL || `http://localhost:${process.env.PORT ?? 4321}`;

const SRC: Record<string, string> = { linkedin: 'LinkedIn', foundit: 'foundit', hirist: 'Hirist', himalayas: 'Himalayas', greenhouse: 'Careers (Greenhouse)', lever: 'Careers (Lever)', ashby: 'Careers (Ashby)' };
const LOC: Record<string, string> = { ahmedabad: 'Ahmedabad', remote: 'Remote', india: 'India' };
const APPLY: Record<string, string> = { 'company-site': 'Company site', 'easy-apply': 'Easy Apply', board: 'Apply on board' };

// dashboard light-theme colours
const TIER = { A: ['#e6f4ea', '#15803d'], B: ['#fdf1e2', '#b45309'], C: ['#eef1f5', '#64748b'] } as const;
const LOC_C: Record<string, [string, string]> = { ahmedabad: ['#e6f4ea', '#15803d'], remote: ['#f1ebff', '#7c3aed'], india: ['#f1f3f6', '#5d6675'] };
const CT_C: Record<string, [string, string]> = { product: ['#e8efff', '#1d4ed8'], service: ['#eef1f5', '#64748b'], agency: ['#fdf1e2', '#b45309'], unknown: ['#f1f3f6', '#5d6675'] };
const AP_C: Record<string, [string, string]> = { 'company-site': ['#e6f4ea', '#15803d'], 'easy-apply': ['#e8efff', '#1d4ed8'], board: ['#f1f3f6', '#5d6675'] };

export interface DigestJob {
  id: string; source: string; title: string; company: string; location: string | null; url: string; apply_url: string | null;
  apply_type: string | null; posted_at: string | null; posted_approx: number; first_seen_at: string; score: number; tier: Tier;
  loc_bucket: string; company_type: string; exp_min: number | null; exp_max: number | null; industry: string | null;
  stack_hits: string[]; reasons: string[]; also_on: Array<{ source: string; url: string }>; status: string;
}

/**
 * Jobs first seen after `since` that are still in the inbox (new/saved), best match first.
 * `postedWithinHours` applies the dashboard's "Last 24h" rule to the posting date: a job can be new to Job Radar
 * yet posted days ago (boards like LinkedIn surface older posts), so first-seen alone isn't enough.
 * Jobs with no known posting date are kept, as on the dashboard.
 */
export async function jobsSince(since: string, tiers: Tier[], postedWithinHours = 0): Promise<DigestJob[]> {
  const marks = tiers.map(() => '?').join(',');
  const postedAfter = postedWithinHours > 0 ? new Date(Date.now() - postedWithinHours * 3600_000).toISOString() : '';
  const rows = await jobsQuery(`SELECT id, source, title, company, location, url, apply_url, apply_type, posted_at, posted_approx, first_seen_at,
      score, tier, loc_bucket, company_type, exp_min, exp_max, industry, stack_hits, reasons, also_on, status
    FROM jobs WHERE first_seen_at > ? AND status IN ('new', 'saved') AND tier IN (${marks})
      AND (? = '' OR posted_at IS NULL OR posted_at >= ?)
    ORDER BY score DESC, posted_at DESC`, [since, ...tiers, postedAfter, postedAfter]);
  return rows.map((r) => ({
    ...r,
    stack_hits: JSON.parse(r.stack_hits || '[]'),
    reasons: JSON.parse(r.reasons || '[]'),
    also_on: JSON.parse(r.also_on || '[]').map((s: string) => JSON.parse(s)),
  }));
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function ago(j: DigestJob): string {
  if (!j.posted_at) return 'date unknown';
  const h = (Date.now() - Date.parse(j.posted_at)) / 36e5;
  const pre = j.posted_approx ? '~' : '';
  if (h < 1) return `${pre}${Math.max(1, Math.round(h * 60))}m ago`;
  if (h < 48) return `${pre}${Math.round(h)}h ago`;
  return `${pre}${Math.round(h / 24)}d ago`;
}

const expText = (j: DigestJob) => (j.exp_min !== null && j.exp_min !== undefined ? `${j.exp_min}${j.exp_max ? '–' + j.exp_max : '+'} yrs` : 'exp n/a');
const badge = (text: string, [bg, fg]: readonly [string, string]) =>
  `<span style="display:inline-block;padding:1px 7px;margin:1px 2px 1px 0;border-radius:5px;background:${bg};color:${fg};font-size:12px;white-space:nowrap">${esc(text)}</span>`;
const fmtTime = (d: Date) => d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

const TD = 'padding:8px 10px;border-bottom:1px solid #e3e6eb;vertical-align:top;font-size:13px;color:#14181f';
const TH = 'padding:8px 10px;border-bottom:2px solid #e3e6eb;text-align:left;font-size:12px;color:#5d6675;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap';

function row(j: DigestJob, i: number): string {
  const [tbg, tfg] = TIER[j.tier] ?? TIER.C;
  const stretch = j.exp_min !== null && j.exp_min > Number(process.env.JOB_RADAR_YOE ?? 4);
  const also = j.also_on.map((a) => `<a href="${esc(a.url)}" style="color:#0f766e">${esc(SRC[a.source] || a.source)}</a>`).join(', ');
  const why = [...j.reasons, ...(j.industry ? [j.industry] : [])].join(' · ');
  return `<tr style="background:${i % 2 ? '#fafbfc' : '#ffffff'}">
    <td style="${TD};text-align:center"><div style="display:inline-block;min-width:38px;padding:5px 4px;border-radius:8px;background:${tbg};color:${tfg};font-weight:700;font-size:15px;line-height:1.1">${j.score}<div style="font-size:10px;font-weight:600">${j.tier}</div></div></td>
    <td style="${TD};min-width:220px"><a href="${esc(j.url)}" style="color:#0f766e;font-weight:600;text-decoration:none">${esc(j.title)}</a>${j.status === 'saved' ? ' <span style="color:#b45309;font-size:12px">★ saved</span>' : ''}
      ${why ? `<div style="color:#8a93a3;font-size:11.5px;margin-top:3px">${esc(why)}</div>` : ''}</td>
    <td style="${TD}"><b>${esc(j.company)}</b></td>
    <td style="${TD}">${esc(j.location || '—')}<br>${badge(LOC[j.loc_bucket] ?? j.loc_bucket, LOC_C[j.loc_bucket] ?? LOC_C.india)}</td>
    <td style="${TD};white-space:nowrap" title="${esc(j.posted_at || '')}">${esc(ago(j))}</td>
    <td style="${TD}">${esc(SRC[j.source] || j.source)}${also ? `<div style="font-size:12px;color:#5d6675">also on ${also}</div>` : ''}</td>
    <td style="${TD}">${badge(j.company_type, CT_C[j.company_type] ?? CT_C.unknown)}</td>
    <td style="${TD}">${badge(expText(j), stretch ? ['#fdecec', '#b91c1c'] : ['#f1f3f6', '#5d6675'])}</td>
    <td style="${TD};max-width:220px">${j.stack_hits.slice(0, 9).map((s) => badge(s, ['#ffffff', '#5d6675'])).join('')}</td>
    <td style="${TD};white-space:nowrap">${j.apply_type ? badge(APPLY[j.apply_type] ?? j.apply_type, AP_C[j.apply_type] ?? AP_C.board) + '<br>' : ''}
      <a href="${esc(j.apply_url || j.url)}" style="display:inline-block;margin-top:4px;padding:4px 10px;border-radius:6px;background:#0f766e;color:#ffffff;text-decoration:none;font-size:12.5px">Apply ↗</a></td>
  </tr>`;
}

export function buildDigest(jobs: DigestJob[], opts: { since: string; postedWithinHours?: number; summary?: RunSummary; test?: boolean }): Mail {
  const shown = jobs.slice(0, MAX_ROWS);
  const topTier = jobs.filter((j) => j.tier === 'A').length;
  const now = new Date();
  const subject = `${opts.test ? '[Test] ' : ''}Job Radar: ${jobs.length ? `${jobs.length} new job${jobs.length === 1 ? '' : 's'}${topTier ? ` (${topTier} top-tier)` : ''}` : 'no new jobs'} · ${fmtTime(now)}`;
  const s = opts.summary;
  const scanLine = s ? `Scanned ${s.scanned} postings · ${s.matched} matched · ${s.newJobs} new this scan${s.errors ? ` · ${s.errors} source errors` : ''}` : '';
  const sinceLine = `New since ${fmtTime(new Date(opts.since))} (IST)${opts.postedWithinHours ? ` · posted in the last ${opts.postedWithinHours}h` : ''}`;

  const table = shown.length
    ? `<table role="presentation" cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;background:#ffffff;border:1px solid #e3e6eb;border-radius:10px">
        <thead><tr>
          <th style="${TH}">Score</th><th style="${TH}">Job</th><th style="${TH}">Company</th><th style="${TH}">Location</th><th style="${TH}">Posted</th>
          <th style="${TH}">Source</th><th style="${TH}">Company type</th><th style="${TH}">Experience</th><th style="${TH}">Stack</th><th style="${TH}">Apply</th>
        </tr></thead>
        <tbody>${shown.map(row).join('')}</tbody>
      </table>
      ${jobs.length > shown.length ? `<p style="color:#5d6675;font-size:13px">+${jobs.length - shown.length} more on the dashboard.</p>` : ''}`
    : `<p style="color:#5d6675;font-size:14px;padding:20px;background:#ffffff;border:1px dashed #e3e6eb;border-radius:10px;text-align:center">No new matching jobs this time.</p>`;

  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f6f7f9">
  <div style="padding:20px 16px;font-family:ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#14181f">
    <h2 style="margin:0 0 4px;font-size:20px">Job Radar</h2>
    <div style="color:#5d6675;font-size:13px;margin-bottom:14px">${esc(sinceLine)}${scanLine ? `<br>${esc(scanLine)}` : ''}</div>
    ${table}
    <p style="color:#8a93a3;font-size:12px;margin-top:16px">Dashboard: <a href="${DASHBOARD}" style="color:#0f766e">${DASHBOARD}</a> . Change the schedule or turn these emails off there under “Auto scan &amp; email”.</p>
  </div></body></html>`;

  const text = [
    'Job Radar',
    sinceLine,
    scanLine,
    '',
    ...(shown.length
      ? shown.map((j) => `[${j.score} ${j.tier}] ${j.title} — ${j.company} · ${j.location || '—'} · ${ago(j)} · ${SRC[j.source] || j.source} · ${j.company_type} · ${expText(j)}${j.apply_type ? ` · ${APPLY[j.apply_type]}` : ''}\n  ${j.apply_url || j.url}`)
      : ['No new matching jobs this time.']),
    '',
    `Dashboard: ${DASHBOARD}`,
  ].filter((l) => l !== undefined).join('\n');

  return { subject, html, text };
}
