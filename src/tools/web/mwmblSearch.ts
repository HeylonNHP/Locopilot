/**
 * Mwmbl's search API (`GET https://api.mwmbl.org/api/v2/search/?q=…`).
 *
 * What is known, and from where (api.mwmbl.org/api/v2/docs and
 * developer.mwmbl.org, read 2026-12-13):
 *   - `q` is the ONLY documented query parameter. Unknown parameters are
 *     accepted and ignored (measured: `count` and `limit` return 200 unchanged),
 *     so the result count is capped HERE, not by the API;
 *   - the response is deliberately SearXNG-shaped:
 *     `{ query, number_of_results, results: [{ url, title, content, engine, score, … }],
 *        monthly_usage, monthly_limit }`. `engine` says where a row came from
 *     (`mwmbl`, `wikipedia`, `google`, `user`, `commons`). A `commons` image
 *     strip arrives separately in `images`, which this module ignores;
 *   - an API key, when there is one, goes in the `X-API-Key` HEADER (the
 *     pricing page's query-parameter wording is out of date), and is what makes
 *     `monthly_usage`/`monthly_limit` non-null;
 *   - FREE TIERS: anonymous 1,000 requests a month at 1 a second, tied to the
 *     address, no sign-up at all; with a free key (email only) 2,000 a month at
 *     5 a second; then $5 per 1,000. Over quota answers 429;
 *   - the index is small and covers the independent web plus Wikipedia, so it
 *     is good for niche and reference material and thin on commercial or news
 *     queries. That is why it sits LAST in `DEFAULT_ENGINE_ORDER`.
 *
 * MEASURED 2026-12-13 (anonymous, from this machine):
 *   - `GET /api/v2/search/?q=…` returned 200 with 4 results for one query and
 *     34 for another (`number_of_results: 34`), in ~1.9 s — well under a second
 *     of work plus latency — so one page can exceed any sensible limit and the
 *     parse loop must stop at `limit`;
 *   - both `title` and `content` are plain text here (unlike v1, whose
 *     `title`/`extract` are arrays of bold-highlight segments).
 *
 * SECRETS. Every failure leaves this module as a fresh `Error` built from the
 * status code and the server's own message. An axios error is never passed
 * on: it carries the request headers, `X-API-Key` included when a key is set,
 * and `WebSearchTool` keeps the error it catches (`cause`) and may rethrow it
 * into a tool result, a log or a debug dump.
 */

import axios from 'axios';

import { SearchEngineRequestError } from '@/tools/web/searchEngineErrors';
import { ConcurrencyLimiter } from '@/util/concurrencyLimiter';

export const MWMBL_SEARCH_URL = 'https://api.mwmbl.org/api/v2/search/';

/**
 * The most results kept from one answer. The API has no count parameter and
 * can return dozens; the tool never asks for more than `resultsPerQuery`.
 */
export const MWMBL_SEARCH_MAX_RESULTS = 20;

/** One search request must answer within this long. */
export const MWMBL_SEARCH_TIMEOUT_MS = 30_000;

/** Results kept as the snippet, from the result's `content`. */
export const MWMBL_SNIPPET_MAX_CHARS = 500;

/**
 * Search requests in flight at once, process-wide. The anonymous tier allows
 * 1 a second, so this only bounds a burst; it is not a rate limiter.
 */
export const MWMBL_SEARCH_MAX_CONCURRENT = 2;

/** The environment variable holding an optional API key. Never `config.json`. */
export const MWMBL_API_KEY_ENV = 'MWMBL_API_KEY';

/** The header the key goes in. Header, not query parameter. */
export const MWMBL_API_KEY_HEADER = 'X-API-Key';

/** Longest piece of the server's error text that is repeated back. */
const ERROR_TEXT_MAX_CHARS = 200;

export interface MwmblSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export const mwmblSearchLimiter = new ConcurrencyLimiter(MWMBL_SEARCH_MAX_CONCURRENT);

/**
 * The optional key, from the environment. Absent, blank or whitespace means the
 * anonymous tier: the engine still works, on 1,000 requests a month.
 */
export function mwmblKeyFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): string | undefined {
  const raw = env[MWMBL_API_KEY_ENV];
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined;
}

/** Mwmbl's error body is not documented as JSON; take a string `error` or `message`. */
function serverMessage(data: unknown): string {
  if (typeof data !== 'object' || data === null) return '';
  const { error, message } = data as { error?: unknown; message?: unknown };
  const text = typeof error === 'string' ? error : typeof message === 'string' ? message : '';
  return text.slice(0, ERROR_TEXT_MAX_CHARS);
}

/** `retry-after` is seconds here, but tolerate a date by ignoring what is not a number. */
function retryAfterSeconds(headers: unknown): number | undefined {
  if (typeof headers !== 'object' || headers === null) return undefined;
  const raw = (headers as Record<string, unknown>)['retry-after'];
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds) : undefined;
}

/** Turn whatever axios threw into an error that holds no request headers. */
function sanitise(err: unknown, signal: AbortSignal | undefined, keyless: boolean): Error {
  if (signal?.aborted) {
    return signal.reason instanceof Error ? signal.reason : new Error('The search was cancelled.');
  }
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    if (status === undefined) {
      const reason = err.code === 'ECONNABORTED' ? 'timed out' : (err.code ?? 'no response');
      return new SearchEngineRequestError(`Mwmbl could not be reached (${reason}).`);
    }
    const detail = serverMessage(err.response?.data);

    // Two different limits answer 429 here: 1 request a second on the anonymous
    // tier, and the monthly allowance. Advising "wait a month" for a one-second
    // throttle would be wrong, so the wait in `retry-after` decides, and only a
    // genuinely long one is described as the monthly pool.
    if (status === 429) {
      const wait = retryAfterSeconds(err.response?.headers);
      if (wait !== undefined && wait <= 5) {
        return new SearchEngineRequestError(
          `Mwmbl rate-limited this address (the anonymous tier allows 1 request a second); retry in about ${wait} s.`,
          429
        );
      }
      return new SearchEngineRequestError(
        `Mwmbl's monthly allowance is used up${
          keyless ? ' (anonymous tier: 1,000 requests a month)' : ''
        }${wait === undefined ? '' : `; it resets in about ${wait} s`}. Set ${MWMBL_API_KEY_ENV} for the 2,000-a-month free key, or wait for the month to reset.${detail ? ` (${detail})` : ''}`,
        429
      );
    }

    const meaning =
      status === 401 || status === 403
        ? keyless
          ? 'the anonymous request was refused'
          : `the API key was refused (check ${MWMBL_API_KEY_ENV})`
        : status === 404
          ? 'the search endpoint moved'
          : 'the request failed';
    return new SearchEngineRequestError(
      `Mwmbl answered HTTP ${status}: ${meaning}${detail ? ` (${detail})` : ''}.`,
      status
    );
  }
  return new SearchEngineRequestError('Mwmbl search failed unexpectedly.');
}

function parseResults(data: unknown, limit: number): MwmblSearchResult[] {
  const raw =
    typeof data === 'object' && data !== null ? (data as { results?: unknown }).results : undefined;
  if (!Array.isArray(raw)) {
    throw new SearchEngineRequestError('Mwmbl answered, but the reply had no results list.');
  }
  const results: MwmblSearchResult[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const { title, url, content } = item as Record<string, unknown>;
    if (typeof url !== 'string' || url.trim() === '') continue;
    results.push({
      title: typeof title === 'string' && title.trim() !== '' ? title.trim() : url.trim(),
      url: url.trim(),
      snippet: typeof content === 'string' ? content.trim().slice(0, MWMBL_SNIPPET_MAX_CHARS) : '',
    });
    if (results.length >= limit) break;
  }
  return results;
}

export interface MwmblSearchOptions {
  signal?: AbortSignal;
  /** Replaceable for tests. */
  limiter?: ConcurrencyLimiter;
  timeoutMs?: number;
}

/**
 * Search once. `key` comes from the caller (the server resolves it from the
 * environment); absent means the anonymous tier, which needs no account.
 *
 * `limit` above the twenty this module keeps is lowered to it, and the parse
 * loop stops there whatever the API sends.
 */
export async function searchMwmbl(
  key: string | undefined,
  query: string,
  limit: number,
  options: MwmblSearchOptions = {}
): Promise<MwmblSearchResult[]> {
  const { signal, limiter = mwmblSearchLimiter, timeoutMs = MWMBL_SEARCH_TIMEOUT_MS } = options;
  const maxResults = Math.max(1, Math.min(Math.floor(limit), MWMBL_SEARCH_MAX_RESULTS));
  const keyless = key === undefined;

  let data: unknown;
  try {
    const response = await limiter.run(
      () =>
        axios.get(MWMBL_SEARCH_URL, {
          // `q` is the only parameter the API documents; nothing else is sent.
          params: { q: query },
          headers: {
            Accept: 'application/json',
            ...(key === undefined ? {} : { [MWMBL_API_KEY_HEADER]: key }),
          },
          timeout: timeoutMs,
          ...(signal ? { signal } : {}),
        }),
      signal
    );
    data = response.data;
  } catch (err) {
    throw sanitise(err, signal, keyless);
  }
  return parseResults(data, maxResults);
}
