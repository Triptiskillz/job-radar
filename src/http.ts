const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class HttpError extends Error {
  status: number;
  constructor(status: number, url: string) {
    super(`HTTP ${status} for ${url}`);
    this.status = status;
  }
}

/** fetch with browser UA, timeout and retry/backoff on 429/5xx/network errors. */
export async function get(url: string, headers: Record<string, string> = {}, retries = 3): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'en-IN,en;q=0.9', ...headers },
        signal: AbortSignal.timeout(25_000),
      });
      if (res.ok) return await res.text();
      if (res.status === 429 || res.status >= 500) {
        lastErr = new HttpError(res.status, url);
        await sleep(2000 * 2 ** attempt);
        continue;
      }
      throw new HttpError(res.status, url);
    } catch (e) {
      if (e instanceof HttpError && e.status < 500 && e.status !== 429) throw e;
      lastErr = e;
      await sleep(1500 * 2 ** attempt);
    }
  }
  throw lastErr;
}

export async function getJson<T = any>(url: string, headers: Record<string, string> = {}): Promise<T> {
  return JSON.parse(await get(url, { Accept: 'application/json', ...headers })) as T;
}

/** Strip HTML tags + decode the common entities. */
export function htmlToText(html: string | undefined | null): string {
  if (!html) return '';
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|li|div|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

/** Run async tasks with a concurrency limit. */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try {
        out[idx] = { status: 'fulfilled', value: await fn(items[idx]) };
      } catch (reason) {
        out[idx] = { status: 'rejected', reason };
      }
    }
  });
  await Promise.all(workers);
  return out;
}
