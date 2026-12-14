import { getJson, htmlToText, sleep } from '../http.ts';
import type { RawJob, SourceContext, SourceResult } from '../types.ts';

/** Himalayas remote-jobs feed (newest first). We page until we pass the collect window. */
export async function himalayas(ctx: SourceContext): Promise<SourceResult> {
  const cutoff = Date.now() / 1000 - ctx.criteria.collectWindowHours * 3600;
  const errors: string[] = [];
  const jobs: RawJob[] = [];
  let url: string | null = 'https://himalayas.app/jobs/api?limit=100';
  let pages = 0;
  try {
    while (url && pages < 40) {
      const d: any = await getJson(url);
      pages++;
      const list: any[] = d?.jobs ?? [];
      for (const j of list) {
        if (Number(j.pubDate) < cutoff) continue;
        const restr: string[] = j.locationRestrictions ?? [];
        // keep worldwide jobs or ones that explicitly allow India
        if (restr.length && !restr.some((r) => /india/i.test(r))) continue;
        jobs.push({
          source: 'himalayas',
          sourceId: j.guid ?? j.applicationLink,
          title: j.title ?? '',
          company: j.companyName ?? '',
          location: `Remote (${restr.length ? restr.join(', ') : 'Worldwide'})`,
          url: j.applicationLink ?? j.guid,
          postedAt: new Date(Number(j.pubDate) * 1000).toISOString(),
          description: htmlToText(j.description).slice(0, 12000),
          remote: true,
          applyType: 'company-site',
        });
      }
      if (!list.length || Math.min(...list.map((j) => Number(j.pubDate))) < cutoff) break;
      url = d.nextCursor ? `https://himalayas.app/jobs/api?limit=100&cursor=${encodeURIComponent(d.nextCursor)}` : null;
      await sleep(400);
    }
  } catch (e) {
    errors.push((e as Error).message);
  }
  ctx.log(`himalayas: ${jobs.length} jobs in window (${pages} pages)`);
  return { jobs, errors };
}
