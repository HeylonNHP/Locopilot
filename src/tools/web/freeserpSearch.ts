/**
 * FreeSerp's search API (`GET https://freeserp.ai/api.php`).
 *
 * What is known, and from where (freeserp.ai, read 2026-12-19, one live call
 * from this machine):
 *   - no key, no sign-up: `index=web` and `q=<urlencoded query>` are the whole
 *     request; `size` asks for a result count and is honoured (measured:
 *     `size=3` returned 3 rows);
 *   - the response is `{ ok, index, query, total, total_note, count, from,
 *     size, sort, ranking, filters, took_ms, engine_ms, cached, results:
 *     [{ url, domain, title, snippet, language, crawled_at, score, site, … }] }`
 *     with `snippet` holding a short text excerpt, so it maps straight to the
 *     house `{ title, url, snippet }`;
 *   - `ok` says whether the query itself succeeded: `ok: true` with an empty or
 *     missing `results` is a valid "nothing found", while `ok: false` carries
 *     the failure and is rebuilt as a plain error here;
 *   - the index is a free third-party service of unknown longevity — described
 *     elsewhere as a one-man operation — and the reply itself says the index
 *     returns the top 100 candidates after de-duplication, with no exhaustive
 *     hit count (`total_note`, measured 2026-12-19). It can vanish without
 *     notice; that is why it sits LAST in `DEFAULT_ENGINE_ORDER`, next to
 *     Mwmbl, as part of the thin-index pair.
 *
 * MEASURED 2026-12-19 (from this machine):
 *   - `GET /api.php?index=web&q=test&size=3` returned `ok: true` with 3 results
 *     in ~5.8 s wall time (the reply reports `took_ms: 5757`), so the 30 s
 *     timeout has room but the engine is slow;
 *   - `title` and `snippet` are plain text; snippets carry `…` highlight marks.
 * The index size, its terms, and whether it honours every documented parameter
 * are NOT verified: CONFIRMATIONS C-071.
 *
 * SECRETS. Every failure leaves this module as a fresh `Error` built from the
 * status code and the server's own message. An axios error is never passed on:
 * `WebSearchTool` keeps the error it catches (`cause`) and may rethrow it into a
 * tool result, a log or a debug dump. There is no key here to leak, but the
 * rule is the house rule and the caller's headers would still be exposed.
 */

import axios from 'axios';

import { SearchEngineRequestError } from '@/tools/web/searchEngineErrors';
import { ConcurrencyLimiter } from '@/util/concurrencyLimiter';

export const FREESERP_SEARCH_URL = 'https://freeserp.ai/api.php';

/**
 * The most results kept from one call. The tool never asks for more than
 * `resultsPerQuery`; the index reports only the top 100 candidates anyway.
 */
export const FREESERP_SEARCH_MAX_RESULTS = 20;

/** One search request must answer within this long. */
export const FREESERP_SEARCH_TIMEOUT_MS = 30_000;

/** Results kept as the snippet, from the result's `snippet` text. */
export const FREESERP_SNIPPET_MAX_CHARS = 500;

/**
 * Search requests in flight at once, process-wide. A free service of unknown
 * capacity; this only bounds a burst, like Mwmbl's.
 */
export const FREESERP_SEARCH_MAX_CONCURRENT = 2;

/** The index this module searches. The only value it is known to take. */
export const FREESERP_INDEX = 'web';

/** Longest piece of the server's error text that is repeated back. */
const ERROR_TEXT_MAX_CHARS = 200;

export interface FreeSerpSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export const freeserpSearchLimiter = new ConcurrencyLimiter(FREESERP_SEARCH_MAX_CONCURRENT);

/** FreeSerp's failure text arrives in `error`, `message` or the body itself. */
function serverMessage(data: unknown): string {
  if (typeof data === 'object' && data !== null) {
    const { error, message } = data as { error?: unknown; message?: unknown };
    const text = typeof error === 'string' ? error : typeof message === 'string' ? message : '';
    if (text !== '') return text.slice(0, ERROR_TEXT_MAX_CHARS);
  }
  // The 429 body of this service's neighbours is plain text; accept that shape.
  return typeof data === 'string' ? data.slice(0, ERROR_TEXT_MAX_CHARS) : '';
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
      return new SearchEngineRequestError(`FreeSerp could not be reached (${reason}).`);
    }
    const detail = serverMessage(err.response?.data);

    if (status === 429) {
      const wait = retryAfterSeconds(err.response?.headers);
      return new SearchEngineRequestError(
        `FreeSerp rate-limited this address${
          wait === undefined ? '' : `; retry in about ${wait} s`
        }. It is a free service${detail ? ` (${detail})` : ''}.`,
        429
      );
    }

    const meaning =
      status === 404 ? 'the search endpoint moved' : 'the request failed';
    return new SearchEngineRequestError(
      `FreeSerp answered HTTP ${status}: ${meaning}${detail ? ` (${detail})` : ''}.`,
      status
    );
  }
  return new SearchEngineRequestError('FreeSerp search failed unexpectedly.');
}

function parseResults(data: unknown, limit: number): FreeSerpSearchResult[] {
  if (typeof data !== 'object' || data === null) {
    throw new SearchEngineRequestError('FreeSerp answered, but the reply was not JSON.');
  }
  const body = data as { ok?: unknown; error?: unknown; message?: unknown; results?: unknown };
  if (body.ok === false) {
    // `ok: false` is the service's own "the query failed"; never an empty answer.
    const detail = serverMessage(data).slice(0, ERROR_TEXT_MAX_CHARS);
    throw new SearchEngineRequestError(
      `FreeSerp reported a failed search${detail ? ` (${detail})` : ''}.`
    );
  }
  const raw = body.results;
  // `ok: true` with an empty or missing results list is an answer: nothing found.
  if (!Array.isArray(raw)) return [];
  const results: FreeSerpSearchResult[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const { title, url, snippet } = item as Record<string, unknown>;
    if (typeof url !== 'string' || url.trim() === '') continue;
    results.push({
      title: typeof title === 'string' && title.trim() !== '' ? title.trim() : url.trim(),
      url: url.trim(),
      snippet: typeof snippet === 'string' ? snippet.trim().slice(0, FREESERP_SNIPPET_MAX_CHARS) : '',
    });
    if (results.length >= limit) break;
  }
  return results;
}

export interface FreeSerpSearchOptions {
  signal?: AbortSignal;
  /** Replaceable for tests. */
  limiter?: ConcurrencyLimiter;
  timeoutMs?: number;
}

/**
 * Search once. Keyless: there is no credential to pass, by design.
 *
 * `limit` above the twenty this module keeps is lowered to it, and the parse
 * loop stops there whatever the API sends.
 */
export async function searchFreeSerp(
  query: string,
  limit: number,
  options: FreeSerpSearchOptions = {}
): Promise<FreeSerpSearchResult[]> {
  const { signal, limiter = freeserpSearchLimiter, timeoutMs = FREESERP_SEARCH_TIMEOUT_MS } =
    options;
  const maxResults = Math.max(1, Math.min(Math.floor(limit), FREESERP_SEARCH_MAX_RESULTS));

  let data: unknown;
  try {
    const response = await limiter.run(
      () =>
        axios.get(FREESERP_SEARCH_URL, {
          params: { index: FREESERP_INDEX, q: query, size: maxResults },
          headers: { Accept: 'application/json' },
          timeout: timeoutMs,
          ...(signal ? { signal } : {}),
        }),
      signal
    );
    data = response.data;
  } catch (err) {
    throw sanitise(err, signal);
  }
  return parseResults(data, maxResults);
}