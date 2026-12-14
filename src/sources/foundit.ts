import { getJson, pool } from '../http.ts';
import type { RawJob, SourceContext, SourceResult } from '../types.ts';

/** RawJob plus the LinkedIn id when foundit is just re-listing a LinkedIn post. */
export type FounditJob = RawJob & { linkedinId?: string };

export async function foundit(ctx: SourceContext): Promise<SourceResult & { jobs: FounditJob[] }> {
  const c = ctx.criteria;
  const yoe = c.profile.yearsOfExperience;
  const days = Math.max(1, Math.ceil(c.collectWindowHours / 24));
  const locs = [...c.locations.primary.filter((p) => p !== 'gift city').map((p) => p[0].toUpperCase() + p.slice(1)), 'India'];
  const tasks = c.keywords.flatMap((kw) => locs.map((loc) => ({ kw, loc })));
  const errors: string[] = [];
  const byId = new Map<string, FounditJob>();

  const results = await pool(tasks, 3, async ({ kw, loc }) => {
    const params = new URLSearchParams({
      sort: '1',
      limit: '50',
      query: kw,
      locations: loc,
      jobFreshness: String(days),
      experienceRanges: `${Math.max(0, yoe - 1)}~${yoe + 1}`,
    });
    const d = await getJson(`https://www.foundit.in/middleware/jobsearch?${params}`, { Referer: 'https://www.foundit.in/' });
    return (d?.jobSearchResponse?.data ?? []) as any[];
  });

  results.forEach((r, i) => {
    if (r.status === 'rejected') { errors.push(`${tasks[i].kw} @ ${tasks[i].loc}: ${(r.reason as Error).message}`); return; }
    for (const j of r.value) {
      const id = String(j.jobId ?? j.id);
      if (byId.has(id)) continue;
      const redirect: string = j.redirectUrl || j.applyUrl || '';
      const li = /linkedin\.com\/jobs\/view\/(\d+)/.exec(redirect)?.[1];
      byId.set(id, {
        source: 'foundit',
        // some foundit listings redirect straight to the employer's own form
        ...(redirect && !li && !/foundit\.in|monsterindia/.test(redirect)
          ? { applyType: 'company-site' as const, applyUrl: redirect }
          : { applyType: 'board' as const }),
        sourceId: id,
        title: j.title ?? '',
        company: j.companyName ?? '',
        location: j.locations ?? '',
        url: j.seoJdUrl ? `https://www.foundit.in${j.seoJdUrl}` : redirect,
        postedAt: j.createdAt ? new Date(Number(j.createdAt)).toISOString() : null,
        expMin: j.minimumExperience?.years ?? null,
        expMax: j.maximumExperience?.years ?? null,
        skills: String(j.skills ?? '').split(',').map((s: string) => s.trim()).filter(Boolean),
        industry: Array.isArray(j.industries) ? j.industries.join(', ') : undefined,
        remote: /remote|work from home/i.test(`${j.locations} ${j.title}`),
        linkedinId: li,
      });
    }
  });
  ctx.log(`foundit: ${byId.size} jobs`);
  return { jobs: [...byId.values()], errors };
}
