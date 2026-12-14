import type { CompanyType, Criteria, LocBucket, RawJob, ScoredJob, Tier } from './types.ts';

const INDIA_RE =
  /\b(india|bharat|bengaluru|bangalore|hyderabad|pune|mumbai|navi mumbai|thane|chennai|delhi|new delhi|ncr|noida|gurugram|gurgaon|ghaziabad|faridabad|kolkata|ahmedabad|gandhinagar|gift city|vadodara|baroda|surat|rajkot|jaipur|indore|bhopal|nagpur|nashik|kochi|cochin|trivandrum|thiruvananthapuram|coimbatore|madurai|mysuru|mysore|mangalore|chandigarh|mohali|lucknow|bhubaneswar|visakhapatnam|vijayawada|vellore|goa|dehradun|telangana|karnataka|maharashtra|gujarat|tamil nadu|kerala|haryana|uttar pradesh)\b/i;

const REMOTE_STRONG_RE =
  /(fully remote|100% remote|remote[- ]first|remote[- ]only|work from home|\bwfh\b|remote\s*\(india\)|remote\s*[-–,/]\s*india|india\s*[-–,/(]\s*remote|location\s*:\s*remote|work mode\s*:\s*remote|work location\s*:\s*remote|remote position|this is a remote|position is remote|role is remote)/i;

const FOREIGN_RE =
  /\b(united states|usa|us|u\.s\.|canada|uk|united kingdom|england|london|europe|emea|eu|germany|berlin|france|paris|spain|netherlands|amsterdam|poland|portugal|ireland|dublin|brazil|mexico|latam|americas|north america|australia|new zealand|singapore|japan|philippines|vietnam|indonesia|malaysia|uae|dubai|israel|tel aviv|new york|san francisco|seattle|toronto|vancouver)\b/i;

const ROLE_RE = /\b(software|developer|engineer|sde|backend|back[- ]end|full[- ]?stack|node|nest|mern|react|next|programmer|application developer)\b/i;

/** A title that names your stack ("Backend Engineer - Java/Node.js") survives `otherStackTitlePatterns`. */
const OWN_STACK_TITLE_RE = /\b(node(\.?js)?|nest(\.?js)?|react(\.?js)?|next(\.?js)?|remix(js)?|javascript|typescript|mern|mean|express(\.?js)?)\b/i;

/** Points for how recently a job was posted, measured at `at` (ms). */
function freshnessBonus(postedAt: string | null | undefined, at: number, c: Criteria): number {
  if (!postedAt) return 0;
  const ageH = (at - Date.parse(postedAt)) / 3600_000;
  return ageH <= 6 ? 5 : ageH <= c.freshWindowHours ? 3 : 0;
}

/** Map a skill keyword to a regex that matches it in free text. */
function skillRe(skill: string): RegExp {
  const map: Record<string, string> = {
    node: '\\bnode(\\.?js)?\\b',
    nestjs: '\\bnest\\.?js\\b',
    typescript: '\\btypescript\\b|\\bts\\b',
    express: '\\bexpress(\\.?js)?\\b',
    postgres: '\\bpostgres(ql)?\\b',
    'next.js': '\\bnext\\.?js\\b',
    react: '\\breact(\\.?js)?\\b',
    remix: '\\bremix(\\.?js)?\\b',
    mongodb: '\\bmongo(db)?\\b',
    'socket.io': '\\bsocket\\.?io\\b',
    'rest api': '\\brest(ful)?\\s*apis?\\b',
    'payment gateway': '\\bpayment\\s*(gateway|integration)s?\\b',
    llm: '\\bllms?\\b',
    ai: '\\b(ai|genai|generative ai)\\b',
    'multi-tenant': '\\bmulti[- ]?tenan(t|cy)\\b',
    'e-commerce': '\\be-?commerce\\b',
    ecommerce: '\\becommerce\\b',
  };
  const src = map[skill] ?? `\\b${skill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`;
  return new RegExp(src, 'i');
}

/**
 * Pull an experience requirement like "3+ years", "2-5 yrs", "2 to 6 years", "minimum of 4 years".
 * Prefers matches near the word "experience"; ignores company-age phrases ("over 25 years as a provider").
 */
export function parseExperience(text: string): { min: number; max: number | null } | null {
  if (!text) return null;
  const re = /(?:minimum(?: of)?|min\.?|at least|atleast)?\s*(\d{1,2})\s*(?:\+|plus)?\s*(?:(?:-|–|—|to)\s*(\d{1,2}))?\s*\+?\s*(?:years?|yrs?)\b/gi;
  type M = { min: number; max: number | null; score: number };
  const found: M[] = [];
  for (const m of text.matchAll(re)) {
    const min = Number(m[1]);
    const max = m[2] ? Number(m[2]) : null;
    if (min > 20 || (max !== null && (max > 30 || max < min))) continue;
    const at = m.index ?? 0;
    const ctx = text.slice(Math.max(0, at - 70), at + m[0].length + 70).toLowerCase();
    if (/(founded|company|history|in business|serving|clients? for|legacy|track record of \d+|over \d+ years (as|in|of (?!experience)))/.test(ctx) && !/experience/.test(ctx)) continue;
    const before = text.slice(Math.max(0, at - 25), at).toLowerCase();
    if (/(sde[- ]?(3|iii)|senior|staff|lead|principal)\W*$/.test(before)) continue; // multi-level postings: skip the higher bands
    const score = /experience|exp\b|hands-on|professional|building|developing|working/.test(ctx) ? 2 : 1;
    found.push({ min, max, score });
  }
  if (!found.length) return null;
  // the first "experience"-flavoured mention is almost always the headline requirement
  // ("4+ years of backend … at least 2 years of TypeScript" → 4)
  const best = Math.max(...found.map((f) => f.score));
  const top = found.find((f) => f.score === best)!;
  return { min: top.min, max: top.max };
}

/** "6 minutes ago", "14 hours ago", "1 day ago", "2 weeks ago" → ISO + approx flag */
export function relativeToIso(text: string, now = Date.now()): { iso: string; approx: boolean } | null {
  const m = /(\d+)\s*(minute|min|hour|hr|day|week|month)s?/i.exec(text || '');
  if (/just now|today|few (seconds|minutes)/i.test(text || '')) return { iso: new Date(now).toISOString(), approx: true };
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  const H = 3600_000;
  let ms: number;
  let approx = false;
  if (unit.startsWith('min')) ms = n * 60_000;
  else if (unit.startsWith('h')) ms = n * H;
  else if (unit === 'day') { ms = n * 24 * H + 6 * H; approx = true; } // "1 day ago" = 24–48h; lean older so it doesn't pass a 24h filter
  else if (unit === 'week') { ms = n * 7 * 24 * H; approx = true; }
  else { ms = n * 30 * 24 * H; approx = true; }
  return { iso: new Date(now - ms).toISOString(), approx };
}

export function normalize(s: string): string {
  return (s || '')
    .toLowerCase()
    .replace(/\b(pvt|private|ltd|limited|inc|llp|llc|india|technologies|technology|solutions|software|services)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function includesAny(hay: string, needles: string[]): boolean {
  const h = ` ${hay.toLowerCase()} `;
  return needles.some((n) => h.includes(n.toLowerCase()));
}

export function classifyCompany(job: RawJob, c: Criteria): CompanyType {
  const name = (job.company || '').toLowerCase();
  if (job.knownProduct) return 'product';
  if (includesAny(name, c.companies.product)) return 'product';
  if (includesAny(name, c.companies.service)) return 'service';
  if (includesAny(name, c.companies.agencyHints)) return 'agency';
  const ind = (job.industry || '').toLowerCase();
  if (/staffing|recruit|human resources/.test(ind)) return 'agency';
  if (/it services|outsourcing|consulting/.test(ind)) return 'service';
  if (/software development|internet|technology, information|financial services|retail|banking|insurance|health|marketplace|e-?learning|motor vehicle|manufacturing/.test(ind)) return 'product';
  if (/\b(infotech|technolabs|infosystems|softech|consultancy|it services|web solutions|digital solutions)\b/.test(name)) return 'service';
  return 'unknown';
}

export function locationBucket(job: RawJob, c: Criteria): LocBucket | null {
  const loc = (job.location || '').toLowerCase();
  const desc = job.description || '';
  if (c.locations.primary.some((p) => loc.includes(p))) return 'ahmedabad';
  const inIndia = INDIA_RE.test(loc) || (!loc && INDIA_RE.test(desc.slice(0, 1500)));
  if (!inIndia && FOREIGN_RE.test(loc)) return null; // e.g. "US | Remote", "Canada (Remote)"
  const remote = job.remote || /\bremote\b/.test(loc) || REMOTE_STRONG_RE.test(desc.slice(0, 4000));
  const openToIndia = inIndia || /india|apac|asia|anywhere|worldwide/i.test(loc) || /\bindia\b/i.test(desc.slice(0, 4000));
  if (remote && c.locations.acceptRemoteIndia && openToIndia) return 'remote';
  if (inIndia && c.locations.acceptAnywhereInIndia) return 'india';
  return null;
}

export type ScoreOutcome = { ok: true; job: ScoredJob } | { ok: false; reason: string };

/**
 * `firstSeenAt` (ms) = when Job Radar first stored this job. The freshness bonus is measured then, so a job
 * that is re-scored on later scans keeps its score instead of losing 3–5 points (and possibly a tier) as it ages.
 */
export function scoreJob(job: RawJob, c: Criteria, now = Date.now(), firstSeenAt = now): ScoreOutcome {
  // "_" is a word character, so "IN_Senior Associate_MERN Developer" would hide MERN from every \b regex
  const title = (job.title || '').replace(/_/g, ' ');
  const company = job.company || '';
  if (!title.trim() || !job.url) return { ok: false, reason: 'missing title/url' };

  if (includesAny(company, c.companies.exclude)) return { ok: false, reason: 'excluded company' };
  for (const p of c.excludeTitlePatterns) {
    if (new RegExp(p, 'i').test(title)) return { ok: false, reason: `title excluded (${p.slice(0, 30)})` };
  }
  if (!OWN_STACK_TITLE_RE.test(title)) {
    for (const p of c.otherStackTitlePatterns ?? []) {
      if (new RegExp(p, 'i').test(title)) return { ok: false, reason: `title excluded (${p.slice(0, 30)})` };
    }
  }
  if (!ROLE_RE.test(title)) return { ok: false, reason: 'title not a dev role' };

  // freshness
  const ageH = job.postedAt ? (now - Date.parse(job.postedAt)) / 3600_000 : null;
  if (ageH !== null && ageH > c.collectWindowHours) return { ok: false, reason: 'too old' };

  // location
  const locBucket = locationBucket(job, c);
  if (!locBucket) return { ok: false, reason: `location (${job.location})` };

  // experience
  const yoe = c.profile.yearsOfExperience;
  let expMin = job.expMin ?? null;
  let expMax = job.expMax ?? null;
  if (expMin === null && job.description) {
    const e = parseExperience(job.description);
    if (e) { expMin = e.min; expMax = e.max; }
  }
  if (expMin === null) {
    const e = parseExperience(title);
    if (e) { expMin = e.min; expMax = e.max; }
  }
  if (expMin !== null && expMin > c.experience.maxMinYears) return { ok: false, reason: `needs ${expMin}+ yrs` };
  if (expMax !== null && expMax < yoe - 1) return { ok: false, reason: `max ${expMax} yrs (too junior)` };

  // stack
  const hay = `${title}\n${(job.skills || []).join(', ')}\n${job.description || ''}`;
  const coreHits = c.skills.core.filter((s) => skillRe(s).test(hay));
  const bonusHits = c.skills.bonus.filter((s) => skillRe(s).test(hay));
  const titleRelevant = /\b(node|nest|backend|back[- ]end|full[- ]?stack|mern|typescript|javascript|next|react|remix)\b/i.test(title);
  if (coreHits.length === 0 && !titleRelevant) return { ok: false, reason: 'no stack match' };

  const companyType = classifyCompany(job, c);
  const reasons: string[] = [];
  let score = 0;

  score += { ahmedabad: 30, remote: 28, india: 12 }[locBucket];
  reasons.push({ ahmedabad: 'Ahmedabad/Gandhinagar', remote: 'Remote (India)', india: 'India' }[locBucket]);

  score += { product: 20, unknown: 10, agency: 8, service: 6 }[companyType];
  reasons.push(`${companyType} company`);

  score += Math.min(30, coreHits.length * 6) + Math.min(8, bonusHits.length) + (titleRelevant ? 4 : 0);

  const seniorTitle = /\b(senior|sr\.?)\b/i.test(title);
  if (/\b(front[- ]?end|ui|ux)\b/i.test(title) && !/full[- ]?stack/i.test(title) && !/\b(react|next|remix)/i.test(title)) { score -= 4; reasons.push('frontend-focused'); }
  if (expMin === null) {
    score += 6;
    if (seniorTitle) { score -= 8; reasons.push('senior title, exp not stated'); }
    else reasons.push('exp not stated');
  } else if (expMin <= yoe) {
    if (seniorTitle) score -= 4;
    score += 15;
    reasons.push(`exp ${expMin}${expMax ? `–${expMax}` : '+'} yrs ✓`);
  } else {
    score += 6;
    reasons.push(`stretch: asks ${expMin}+ yrs`);
  }

  score += freshnessBonus(job.postedAt, firstSeenAt, c);

  score = Math.max(0, Math.min(100, Math.round(score)));
  const tier: Tier = score >= 70 ? 'A' : score >= 52 ? 'B' : 'C';

  return {
    ok: true,
    job: {
      ...job,
      expMin,
      expMax,
      id: `${job.source}:${job.sourceId}`,
      dedupeKey: `${normalize(company)}|${normalize(title)}`,
      score,
      tier,
      locBucket,
      companyType,
      stackHits: [...coreHits, ...bonusHits],
      reasons,
    },
  };
}
