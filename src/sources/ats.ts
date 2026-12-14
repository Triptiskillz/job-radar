import { getJson, htmlToText, pool } from '../http.ts';
import type { RawJob, SourceContext, SourceResult } from '../types.ts';

/**
 * Company career pages via public ATS APIs (exact publish timestamps).
 * Greenhouse: first_published · Lever: createdAt · Ashby: publishedAt
 */
export async function ats(ctx: SourceContext): Promise<SourceResult> {
  const cfg = ctx.criteria.sources.ats;
  const cutoff = Date.now() - ctx.criteria.collectWindowHours * 3600_000;
  const errors: string[] = [];
  const jobs: RawJob[] = [];

  type Task = { kind: 'greenhouse' | 'lever' | 'ashby'; slug: string };
  const tasks: Task[] = [
    ...cfg.greenhouse.map((slug) => ({ kind: 'greenhouse' as const, slug })),
    ...cfg.lever.map((slug) => ({ kind: 'lever' as const, slug })),
    ...cfg.ashby.map((slug) => ({ kind: 'ashby' as const, slug })),
  ];

  const results = await pool(tasks, 6, async ({ kind, slug }): Promise<RawJob[]> => {
    if (kind === 'greenhouse') {
      const d: any = await getJson(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`);
      const company = d?.meta?.name ?? slug;
      return (d.jobs ?? [])
        .filter((j: any) => Date.parse(j.first_published ?? j.updated_at) >= cutoff)
        .map((j: any) => ({
          source: 'greenhouse', sourceId: String(j.id), title: j.title, company: j.company_name ?? company,
          location: j.location?.name ?? '', url: j.absolute_url,
          postedAt: new Date(j.first_published ?? j.updated_at).toISOString(),
          description: htmlToText(htmlToText(j.content)).slice(0, 12000), // GH double-encodes HTML
          knownProduct: true, applyType: 'company-site', applyUrl: `${j.absolute_url}#app`,
        }));
    }
    if (kind === 'lever') {
      const d: any[] = await getJson(`https://api.lever.co/v0/postings/${slug}?mode=json`);
      return d
        .filter((j) => j.createdAt >= cutoff)
        .map((j) => ({
          source: 'lever', sourceId: j.id, title: j.text, company: slug,
          location: `${j.categories?.location ?? ''} ${j.workplaceType === 'remote' ? 'Remote' : ''}`.trim(),
          url: j.hostedUrl, postedAt: new Date(j.createdAt).toISOString(),
          description: `${j.descriptionPlain ?? ''}\n${(j.lists ?? []).map((l: any) => `${l.text}\n${htmlToText(l.content)}`).join('\n')}`.slice(0, 12000),
          remote: j.workplaceType === 'remote', knownProduct: true,
          applyType: 'company-site', applyUrl: j.applyUrl ?? `${j.hostedUrl}/apply`,
        }));
    }
    const d: any = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${slug}`);
    return (d.jobs ?? [])
      .filter((j: any) => Date.parse(j.publishedAt) >= cutoff)
      .map((j: any) => ({
        source: 'ashby', sourceId: j.id ?? j.jobUrl, title: j.title, company: slug,
        location: [j.location, ...(j.secondaryLocations ?? []).map((s: any) => s.location), j.isRemote ? 'Remote' : ''].filter(Boolean).join(', '),
        url: j.jobUrl, postedAt: new Date(j.publishedAt).toISOString(),
        description: (j.descriptionPlain ?? htmlToText(j.descriptionHtml)).slice(0, 12000),
        remote: !!j.isRemote, knownProduct: true,
        applyType: 'company-site', applyUrl: j.applyUrl ?? `${j.jobUrl}/application`,
      }));
  });

  results.forEach((r, i) => {
    if (r.status === 'fulfilled') jobs.push(...r.value);
    else errors.push(`${tasks[i].kind}/${tasks[i].slug}: ${(r.reason as Error).message}`);
  });
  ctx.log(`ats: ${jobs.length} jobs in window from ${tasks.length} company boards`);
  return { jobs, errors };
}
