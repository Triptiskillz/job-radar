import { get, htmlToText, sleep } from '../http.ts';
import { relativeToIso } from '../score.ts';
import type { RawJob, SourceContext, SourceResult } from '../types.ts';

const SEARCH = 'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search';
const DETAIL = 'https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/';

const decode = (s: string) => htmlToText(s).replace(/\s+/g, ' ').trim();

// The guest search API returns 10 cards per call; `start` is a result offset, so pages must step by 10
// (stepping by 25 silently skipped results 10–24, 35–49, …).
const PAGE_SIZE = 10;
const pageStarts = (depth: number) => Array.from({ length: Math.ceil(depth / PAGE_SIZE) }, (_, i) => i * PAGE_SIZE);

function parseCards(html: string): RawJob[] {
  const out: RawJob[] = [];
  for (const card of html.split('<li>').slice(1)) {
    const id = /urn:li:jobPosting:(\d+)/.exec(card)?.[1];
    if (!id) continue;
    const pick = (re: RegExp) => decode(re.exec(card)?.[1] ?? '');
    const rel = relativeToIso(pick(/<time[^>]*>([\s\S]*?)<\/time>/));
    out.push({
      source: 'linkedin',
      sourceId: id,
      title: pick(/base-search-card__title">([\s\S]*?)<\/h3>/),
      company: pick(/base-search-card__subtitle">[\s\S]*?>([\s\S]*?)<\/a>/) || pick(/base-search-card__subtitle">([\s\S]*?)<\/h4>/),
      location: pick(/job-search-card__location">([\s\S]*?)<\/span>/),
      url: `https://www.linkedin.com/jobs/view/${id}`,
      postedAt: rel?.iso ?? null,
      postedApprox: rel?.approx ?? true,
    });
  }
  return out;
}

/** Guest search across keywords × (Ahmedabad/Gandhinagar, remote India, India). */
export async function linkedin(ctx: SourceContext): Promise<SourceResult> {
  const c = ctx.criteria;
  const errors: string[] = [];
  const byId = new Map<string, RawJob>();
  const tpr = `r${Math.round(c.collectWindowHours * 3600)}`;

  const searches: Array<{ location: string; remote?: boolean }> = [
    ...c.locations.primary
      .filter((p) => p !== 'gift city')
      .map((p) => ({ location: `${p[0].toUpperCase()}${p.slice(1)}, Gujarat, India` })),
    ...(c.locations.acceptRemoteIndia ? [{ location: 'India', remote: true }] : []),
    ...(c.locations.acceptAnywhereInIndia ? [{ location: 'India' }] : []),
  ];

  for (const kw of c.keywords) {
    for (const s of searches) {
      // Depth = how many results to walk: 80 for all-India, 50 for city / remote searches.
      const pages = pageStarts(s.location === 'India' && !s.remote ? 80 : 50);
      const seenInSearch = new Set<string>();
      for (const start of pages) {
        const params = new URLSearchParams({ keywords: kw, location: s.location, f_TPR: tpr, start: String(start) });
        if (s.remote) params.set('f_WT', '2');
        if (s.location === 'India' && !s.remote) params.set('f_E', '2,3,4'); // entry/associate/mid-senior
        try {
          const cards = parseCards(await get(`${SEARCH}?${params}`));
          const before = seenInSearch.size;
          for (const j of cards) {
            seenInSearch.add(j.sourceId);
            // LinkedIn's remote filter is loose (returns onsite city jobs too). Trust it only when the card's
            // location is country-level ("India") or says Remote; otherwise score.ts checks the description.
            const looksRemote = !!s.remote && /^india$|remote/i.test(j.location.trim());
            const prev = byId.get(j.sourceId);
            if (prev) { if (looksRemote) prev.remote = true; continue; }
            if (looksRemote) j.remote = true;
            byId.set(j.sourceId, j);
          }
          // A short page is the last one. A page that only repeats this search's earlier cards means
          // LinkedIn is looping past the end of the results.
          if (cards.length < PAGE_SIZE || seenInSearch.size === before) break;
        } catch (e) {
          errors.push(`search "${kw}" @ ${s.location}: ${(e as Error).message}`);
          break;
        }
        await sleep(c.sources.linkedin.delayMs / 2);
      }
    }
  }
  ctx.log(`linkedin: ${byId.size} unique cards`);
  return { jobs: [...byId.values()], errors };
}

/** Fetch description, industry and the authoritative "posted X ago" for a LinkedIn job (mutates job). */
export async function enrichLinkedin(job: RawJob): Promise<void> {
  const html = await get(DETAIL + job.sourceId);
  const desc = /show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1];
  if (desc) job.description = htmlToText(desc).slice(0, 12000);
  for (const m of html.matchAll(/description__job-criteria-subheader">\s*([\s\S]*?)\s*<\/h3>\s*<span[^>]*>\s*([\s\S]*?)\s*<\/span>/g)) {
    if (decode(m[1]) === 'Industries') job.industry = decode(m[2]);
  }
  const posted = /posted-time-ago__text[^>]*>([\s\S]*?)</.exec(html)?.[1];
  const rel = posted ? relativeToIso(decode(posted)) : null;
  if (rel) { job.postedAt = rel.iso; job.postedApprox = rel.approx; }
  // Guest pages hide the external URL (login only) but show which kind of Apply button it is.
  if (/apply-button__offsite/.test(html)) job.applyType = 'company-site';
  else if (/apply-link-onsite/.test(html)) job.applyType = 'easy-apply';
  if (!job.title) job.title = decode(/topcard__title"?[^>]*>([\s\S]*?)</.exec(html)?.[1] ?? '');
  if (!job.company) job.company = decode(/topcard__org-name-link[^>]*>([\s\S]*?)</.exec(html)?.[1] ?? '');
  if (!job.location) job.location = decode(/topcard__flavor--bullet">([\s\S]*?)</.exec(html)?.[1] ?? '');
}
