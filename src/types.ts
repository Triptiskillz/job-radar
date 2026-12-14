export type SourceName = 'linkedin' | 'foundit' | 'hirist' | 'himalayas' | 'greenhouse' | 'lever' | 'ashby';

/** What every source adapter returns. Only title/company/url/source/sourceId are mandatory. */
export interface RawJob {
  source: SourceName;
  sourceId: string;
  title: string;
  company: string;
  location: string;
  url: string;
  /** ISO timestamp; null when the source gives no usable date. */
  postedAt: string | null;
  /** True when postedAt is derived from fuzzy text like "1 day ago". */
  postedApprox?: boolean;
  description?: string;
  expMin?: number | null;
  expMax?: number | null;
  skills?: string[];
  remote?: boolean;
  industry?: string;
  /** Sources where the company is known to be a product company (curated ATS lists). */
  knownProduct?: boolean;
  /** How applying works: on the company's own form, LinkedIn Easy Apply, or inside the job board. */
  applyType?: ApplyType;
  /** Direct link to the application form when the source exposes it (ATS pages). */
  applyUrl?: string;
}

export type ApplyType = 'company-site' | 'easy-apply' | 'board';

export type LocBucket = 'ahmedabad' | 'remote' | 'india';
export type CompanyType = 'product' | 'service' | 'agency' | 'unknown';
export type Tier = 'A' | 'B' | 'C';

export interface ScoredJob extends RawJob {
  id: string;
  dedupeKey: string;
  score: number;
  tier: Tier;
  locBucket: LocBucket;
  companyType: CompanyType;
  stackHits: string[];
  reasons: string[];
}

export interface Criteria {
  profile: { name: string; yearsOfExperience: number };
  collectWindowHours: number;
  freshWindowHours: number;
  keywords: string[];
  locations: { primary: string[]; acceptRemoteIndia: boolean; acceptAnywhereInIndia: boolean };
  experience: { maxMinYears: number };
  skills: { core: string[]; bonus: string[] };
  excludeTitlePatterns: string[];
  /** Other-stack title patterns (Java, Python, .NET…), skipped when the title also names Node/Nest/TypeScript/MERN. */
  otherStackTitlePatterns?: string[];
  companies: { exclude: string[]; product: string[]; service: string[]; agencyHints: string[] };
  sources: {
    linkedin: { enabled: boolean; detailFetchLimit: number; delayMs: number };
    foundit: { enabled: boolean };
    hirist: { enabled: boolean };
    himalayas: { enabled: boolean };
    ats: { enabled: boolean; greenhouse: string[]; lever: string[]; ashby: string[] };
  };
}

export interface SourceContext {
  criteria: Criteria;
  /** IDs (source:sourceId) already stored with a description — lets sources skip detail fetches. */
  knownIds: Set<string>;
  log: (msg: string) => void;
}

export interface SourceResult {
  jobs: RawJob[];
  errors: string[];
}
