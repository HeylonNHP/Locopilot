/**
 * Keenable's public search endpoint (`POST https://api.keenable.ai/v1/search/public`).
 *
 * What is known, and from where (docs.keenable.ai and agentapilist.com, read
 * 2026-12-13):
 *   - no account, no key: the `public` endpoint is the keyless one, and the
 *     only credential is `X-Keenable-Title`, which just names the calling app;
 *   - request body `{ query, mode, max_results }`; `mode` MUST be `pro` or
 *     `realtime` (anything else is a 400 `invalid_parameter`), and the
 *     parameter list is closed — an unknown name is rejected with
 *     `unknown_parameter` and a list of the accepted ones (`snippet_max_length`,
 *     `published_after`, `site`, `exclude_domains`, …);
 *   - response `{ query, mode, results: [{ title, url, description, snippet, … }] }`,
 *     where `description` was empty in every call and `snippet` holds the text;
 *   - every response carries `x-ratelimit-limit: 1000`, `x-ratelimit-remaining`
 *     and `x-ratelimit-reset`, so the allowance is announced rather than
 *     guessed. 1,000 requests an hour, at most 10 a second, per network address;
 *   - TERMS: the vendor's terms were reported (agentapilist.com, unverified
 *     here) as allowing personal use but not "commercial exploitation unless
 *     expressly authorized", and prohibiting scraping and data-mining. Check
 *     them before running this for anything commercial: CONFIRMATIONS C-053.
 *
 * MEASURED 2026-12-13 (keyless, from this machine):
 *   - `mode: "realtime"` returned real results in ~1 s; `max_results` 3 and 50
 *     both honoured exactly (50 returned 50), and the header trio above was
 *     present on every call with `remaining` counting down;
 *   - `mode: "web"` was rejected (400 `invalid_parameter`), and an unknown
 *     `limit` parameter was rejected (400 `unknown_parameter`);
 *   - a successful result row carries `snippet` with page text in it, and
 *     `description` empty, which is why the parser prefers `snippet`.
 * So, unlike Tavily, this engine ANNOUNCES its budget and has no per-second
 * problem at our volume; the cap is 1,000 an hour. Concurrency is capped at 4
 * only to keep one `run()` from opening a dozen sockets.
 *
 * SECRETS. Every failure leaves this module as a fresh `Error` built from the
 * status code and the server's own message. An axios error is never passed
 * on: it carries the request headers, and `WebSearchTool` keeps the error it
 * catches (`cause`) and may rethrow it into a tool result, a log or a debug
 * dump. There is no key here to leak, but the rule is the house rule and the
 * caller's headers would still be exposed.
 */

import axios from 'axios';

import { SearchEngineRequestError } from '@/tools/web/searchEngineErrors';
import { ConcurrencyLimiter } from '@/util/concurrencyLimiter';

export const KEENABLE_SEARCH_URL = 'https://api.keenable.ai/v1/search/public';

/**
 * The most results asked for in one call. The endpoint accepted 50, but the
 * tool never asks for more than `resultsPerQuery` (15 by default), and a
 * smaller answer is a smaller body to parse and pay attention to.
 */
export const KEENABLE_SEARCH_MAX_RESULTS = 20;

/** One search request must answer within this long. */
export const KEENABLE_SEARCH_TIMEOUT_MS = 30_000;

/** Results kept as the snippet, from the endpoint's `snippet` text. */
export const KEENABLE_SNIPPET_MAX_CHARS = 500;

/** Search requests in flight at once, process-wide. The endpoint allows 10 a second. */
export const KEENABLE_SEARCH_MAX_CONCURRENT = 4;

/** The only credential the public endpoint takes: the name of the calling app. */
export const KEENABLE_TITLE_HEADER = 'X-Keenable-Title';
export const KEENABLE_TITLE = 'Locopilot';

/** The search mode that answered fastest in the measurement above. */
export const KEENABLE_SEARCH_MODE = 'realtime';

/** Longest piece of the server's error text that is repeated back. */
const ERROR_TEXT_MAX_CHARS = 200;

export interface KeenableSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export const keenableSearchLimiter = new ConcurrencyLimiter(KEENABLE_SEARCH_MAX_CONCURRENT);

/** Keenable's error body is `{ error, message, type, code, … }`, flat, not nested. */
function serverError(data: unknown): { code: string; message: string } {
  if (typeof data !== 'object' || data === null) return { code: '', message: '' };
  const { code, message } = data as { code?: unknown; message?: unknown };
  return {
    code: typeof code === 'string' ? code : '',
    message: typeof message === 'string' ? message.slice(0, ERROR_TEXT_MAX_CHARS) : '',
  };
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
function sanitise(err: unknown, signal: AbortSignal | undefined): Error {
  if (signal?.aborted) {
    return signal.reason instanceof Error ? signal.reason : new Error('The search was cancelled.');
  }
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    if (status === undefined) {
      const reason = err.code === 'ECONNABORTED' ? 'timed out' : (err.code ?? 'no response');
      return new SearchEngineRequestError(`Keenable could not be reached (${reason}).`);
    }
    const { code, message } = serverError(err.response?.data);
    const detail = message ? ` (${message})` : '';

    // The endpoint has TWO limits and both answer 429: the hourly pool (named in
    // the body's `code`) and a per-second one that carries only `retry-after`.
    // Saying "hourly allowance reached, turn the engine off" for a one-second
    // throttle would send the user to Settings for no reason.
    if (status === 429) {
      const wait = retryAfterSeconds(err.response?.headers);
      const perSecond = code !== 'public_rate_limit_hourly' && wait !== undefined && wait <= 60;
      if (perSecond) {
        return new SearchEngineRequestError(
          `Keenable rate-limited this address (keyless mode allows 10 requests a second); retry in about ${wait} s.${detail}`,
          429
        );
      }
      return new SearchEngineRequestError(
        `Keenable's free hourly allowance (keyless mode) was reached${
          wait === undefined ? '' : `; it resets in about ${wait} s`
        }. Retry later, or turn this engine off in Settings.${detail}`,
        429
      );
    }

    const meaning =
      status === 401 || status === 403
        ? 'keyless mode was refused'
        : status === 400 && code === 'invalid_parameter'
          ? 'the request was rejected (a parameter this engine sends is no longer accepted)'
          : status === 400
            ? 'the request was rejected'
            : 'the request failed';
    return new SearchEngineRequestError(
      `Keenable answered HTTP ${status}: ${meaning}${detail}.`,
      status
    );
  }
  return new SearchEngineRequestError('Keenable search failed unexpectedly.');
}

function parseResults(data: unknown, limit: number): KeenableSearchResult[] {
  const raw =
    typeof data === 'object' && data !== null ? (data as { results?: unknown }).results : undefined;
  if (!Array.isArray(raw)) {
    throw new SearchEngineRequestError('Keenable answered, but the reply had no results list.');
  }
  const results: KeenableSearchResult[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const { title, url, snippet, description } = item as Record<string, unknown>;
    if (typeof url !== 'string' || url.trim() === '') continue;
    // `snippet` carries the text; `description` is deprecated and has been empty
    // in every call, so a blank `snippet` falls back rather than winning.
    const text = typeof snippet === 'string' && snippet.trim() !== '' ? snippet : description;
    results.push({
      title: typeof title === 'string' && title.trim() !== '' ? title.trim() : url.trim(),
      url: url.trim(),
      snippet: typeof text === 'string' ? text.trim().slice(0, KEENABLE_SNIPPET_MAX_CHARS) : '',
    });
    if (results.length >= limit) break;
  }
  return results;
}

export interface KeenableSearchOptions {
  signal?: AbortSignal;
  /** Replaceable for tests. */
  limiter?: ConcurrencyLimiter;
  timeoutMs?: number;
}

/**
 * Search once. Keyless: there is no credential to pass, by design.
 *
 * `limit` above the twenty this module asks for is lowered to it.
 */
export async function searchKeenable(
  query: string,
  limit: number,
  options: KeenableSearchOptions = {}
): Promise<KeenableSearchResult[]> {
  const {
    signal,
    limiter = keenableSearchLimiter,
    timeoutMs = KEENABLE_SEARCH_TIMEOUT_MS,
  } = options;
  const maxResults = Math.max(1, Math.min(Math.floor(limit), KEENABLE_SEARCH_MAX_RESULTS));

  let data: unknown;
  try {
    const response = await limiter.run(
      () =>
        axios.post(
          KEENABLE_SEARCH_URL,
          { query, mode: KEENABLE_SEARCH_MODE, max_results: maxResults },
          {
            headers: {
              'Content-Type': 'application/json',
              [KEENABLE_TITLE_HEADER]: KEENABLE_TITLE,
            },
            timeout: timeoutMs,
            ...(signal ? { signal } : {}),
          }
        ),
      signal
    );
    data = response.data;
  } catch (err) {
    throw sanitise(err, signal);
  }
  return parseResults(data, maxResults);
}
