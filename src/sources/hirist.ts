import { getJson, pool } from '../http.ts';
import type { RawJob, SourceContext, SourceResult } from '../types.ts';

export async function hirist(ctx: SourceContext): Promise<SourceResult> {
  const c = ctx.criteria;
  const days = Math.max(1, Math.ceil(c.collectWindowHours / 24));
  const errors: string[] = [];
  const byId = new Map<string, RawJob>();

  const results = await pool(c.keywords, 3, async (kw) => {
    const params = new URLSearchParams({ query: kw, page: '0', size: '50', sort: 'date', posting: String(days) });
    const d = await getJson(`https://gladiator.hirist.tech/job/search?${params}`);
    return (d?.data ?? []) as any[];
  });

  results.forEach((r, i) => {
    if (r.status === 'rejected') { errors.push(`${c.keywords[i]}: ${(r.reason as Error).message}`); return; }
    for (const j of r.value) {
      const id = String(j.id);
      if (byId.has(id)) continue;
      const locs: string[] = (j.locations ?? j.location ?? []).map((l: any) => l.name);
      const remote = j.workFromHome === 1 || locs.some((l) => /remote/i.test(l));
      byId.set(id, {
        source: 'hirist',
        applyType: 'board',
        sourceId: id,
        title: j.title ?? j.jobdesignation ?? '',
        company: j.companyData?.companyName || j.creatorDomainName || '',
        location: [...locs, remote ? 'Remote' : '', 'India'].filter(Boolean).join(', '),
        url: j.jobDetailUrl ?? `https://www.hirist.tech/j/${id}`,
        postedAt: j.createdTimeMs ? new Date(Number(j.createdTimeMs)).toISOString() : null,
        expMin: j.min ?? null,
        expMax: j.max ?? null,
        skills: (j.tags ?? []).map((t: any) => t.name),
        remote,
      });
    }
  });
  ctx.log(`hirist: ${byId.size} jobs`);
  return { jobs: [...byId.values()], errors };
}
