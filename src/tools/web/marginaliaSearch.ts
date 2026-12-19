/**
 * Marginalia Search's API (`GET https://api2.marginalia-search.com/search`).
 *
 * What is known, and from where (docs at docs.marginalia.nu, read 2026-12-19):
 *   - the request is `?query=<urlencoded>&count=<n>` with the key in an
 *     `API-Key` HEADER. The key may be the shared word `public` — no sign-up,
 *     but one pooled quota for everyone using it, which in practice is
 *     saturated most of the time;
 *   - a personal free non-commercial key comes by emailing
 *     contact@marginalia-search.com. Its exact quota is NOT documented and NOT
 *     verified here: CONFIRMATIONS C-072;
 *   - the response is `{ query, license, results: [{ url, title, description,
 *     rank, … }] }`, where `description` is the snippet text;
 *   - an exhausted quota answers HTTP 429 with the PLAIN-TEXT body
 *     `QPM Limit Exceeded` (measured 2026-12-19 against `public`), not JSON, so
 *     the error parser takes text as well as an `error`/`message` field;
 *   - the index is the independent web (a lot of small and personal sites),
 *     and its results are licensed CC-BY-NC-SA. It sits near the end of
 *     `DEFAULT_ENGINE_ORDER`, ahead of the thin-index pair (Mwmbl, FreeSerp),
 *     because with the shared `public` quota it usually fails over anyway.
 * Unlike a key-required engine, a missing `MARGINALIA_API_KEY` is NOT an
 * unavailable engine: `marginaliaKeyFromEnv` falls back to `public`, and the
 * engine is tried and simply rate-limited when the pool is dry.
 *
 * SECRETS. Every failure leaves this module as a fresh `Error` built from the
 * status code and the server's own message. An axios error is never passed on:
 * it carries the request headers, `API-Key` included when a personal key is
 * set, and `WebSearchTool` keeps the error it catches (`cause`) and may rethrow
 * it into a tool result, a log or a debug dump. The shared word `public` is not
 * a secret and appears in the 429 hint on purpose.
 */

import axios from 'axios';

import { SearchEngineRequestError } from '@/tools/web/searchEngineErrors';
import { ConcurrencyLimiter } from '@/util/concurrencyLimiter';

export const MARGINALIA_SEARCH_URL = 'https://api2.marginalia-search.com/search';

/**
 * The most results asked for in one call. The tool never asks for more than
 * `resultsPerQuery`.
 */
export const MARGINALIA_SEARCH_MAX_RESULTS = 20;

/** One search request must answer within this long. */
export const MARGINALIA_SEARCH_TIMEOUT_MS = 30_000;

/** Results kept as the snippet, from the result's `description` text. */
export const MARGINALIA_SNIPPET_MAX_CHARS = 500;

/**
 * Search requests in flight at once, process-wide. The shared quota is the
 * real limit; this only bounds a burst, like Mwmbl's and FreeSerp's.
 */
export const MARGINALIA_SEARCH_MAX_CONCURRENT = 2;

/** The environment variable holding the optional personal API key. Never `config.json`. */
export const MARGINALIA_API_KEY_ENV = 'MARGINALIA_API_KEY';

/** The header the key goes in. */
export const MARGINALIA_API_KEY_HEADER = 'API-Key';

/** The shared, sign-up-free key. Not a secret: everyone uses the same word. */
export const MARGINALIA_PUBLIC_KEY = 'public';

/** Where a free personal (non-commercial) key comes from, for the 429 hint. */
export const MARGINALIA_KEY_EMAIL = 'contact@marginalia-search.com';

/** Longest piece of the server's error text that is repeated back. */
const ERROR_TEXT_MAX_CHARS = 200;

export interface MarginaliaSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export const marginaliaSearchLimiter = new ConcurrencyLimiter(MARGINALIA_SEARCH_MAX_CONCURRENT);

/**
 * The key, from the environment: `MARGINALIA_API_KEY`, trimmed. Absent, blank
 * or whitespace means the shared `public` key — the engine is ALWAYS usable,
 * unlike a key-required engine, which throws `SearchEngineUnavailableError`.
 */
export function marginaliaKeyFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): string {
  const raw = env[MARGINALIA_API_KEY_ENV];
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : MARGINALIA_PUBLIC_KEY;
}

/** Marginalia's error body is plain text (`QPM Limit Exceeded`); also accept `error`/`message` JSON. */
function serverMessage(data: unknown): string {
  if (typeof data === 'string') return data.slice(0, ERROR_TEXT_MAX_CHARS);
  if (typeof data === 'object' && data !== null) {
    const { error, message } = data as { error?: unknown; message?: unknown };
    const text = typeof error === 'string' ? error : typeof message === 'string' ? message : '';
    if (text !== '') return text.slice(0, ERROR_TEXT_MAX_CHARS);
  }
  return '';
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
function sanitise(err: unknown, signal: AbortSignal | undefined, publicQuota: boolean): Error {
  if (signal?.aborted) {
    return signal.reason instanceof Error ? signal.reason : new Error('The search was cancelled.');
  }
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    if (status === undefined) {
      const reason = err.code === 'ECONNABORTED' ? 'timed out' : (err.code ?? 'no response');
      return new SearchEngineRequestError(`Marginalia could not be reached (${reason}).`);
    }
    const detail = serverMessage(err.response?.data);

    if (status === 429) {
      const wait = retryAfterSeconds(err.response?.headers);
      const waited = wait === undefined ? '' : `; it resets in about ${wait} s`;
      // The hint at the free personal key is only true when the key in use is
      // the shared `public` word; a 429 on a personal key is the normal message.
      if (publicQuota && detail.toLowerCase().includes('qpm')) {
        return new SearchEngineRequestError(
          `Marginalia's shared public quota is exhausted${waited}. A free personal non-commercial key is available by emailing ${MARGINALIA_KEY_EMAIL}, then set ${MARGINALIA_API_KEY_ENV} to it.${detail ? ` (${detail})` : ''}`,
          429
        );
      }
      return new SearchEngineRequestError(
        `Marginalia rate-limited this address${waited}.${detail ? ` (${detail})` : ''}`,
        429
      );
    }

    const meaning =
      status === 401 || status === 403
        ? `the API key was refused (check ${MARGINALIA_API_KEY_ENV}; ${MARGINALIA_PUBLIC_KEY} is the sign-up-free fallback)`
        : status === 404
          ? 'the search endpoint moved'
          : 'the request failed';
    return new SearchEngineRequestError(
      `Marginalia answered HTTP ${status}: ${meaning}${detail ? ` (${detail})` : ''}.`,
      status
    );
  }
  return new SearchEngineRequestError('Marginalia search failed unexpectedly.');
}

function parseResults(data: unknown, limit: number): MarginaliaSearchResult[] {
  if (typeof data !== 'object' || data === null) {
    throw new SearchEngineRequestError(
      `Marginalia answered, but the reply was not JSON (plain text is its quota-exhausted 429; this was HTTP 2xx).`
    );
  }
  const raw = (data as { results?: unknown }).results;
  if (!Array.isArray(raw)) {
    throw new SearchEngineRequestError('Marginalia answered, but the reply had no results list.');
  }
  const results: MarginaliaSearchResult[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const { title, url, description } = item as Record<string, unknown>;
    if (typeof url !== 'string' || url.trim() === '') continue;
    results.push({
      title: typeof title === 'string' && title.trim() !== '' ? title.trim() : url.trim(),
      url: url.trim(),
      snippet:
        typeof description === 'string'
          ? description.trim().slice(0, MARGINALIA_SNIPPET_MAX_CHARS)
          : '',
    });
    if (results.length >= limit) break;
  }
  return results;
}

export interface MarginaliaSearchOptions {
  signal?: AbortSignal;
  /** Replaceable for tests. */
  limiter?: ConcurrencyLimiter;
  timeoutMs?: number;
}

/**
 * Search once. `key` comes from the caller (the server resolves it with
 * `marginaliaKeyFromEnv`); absent, blank or whitespace means the shared
 * `public` key, so the engine is always tryable.
 *
 * `limit` above the twenty this module asks for is lowered to it.
 */
export async function searchMarginalia(
  key: string | undefined,
  query: string,
  limit: number,
  options: MarginaliaSearchOptions = {}
): Promise<MarginaliaSearchResult[]> {
  const { signal, limiter = marginaliaSearchLimiter, timeoutMs = MARGINALIA_SEARCH_TIMEOUT_MS } =
    options;
  const maxResults = Math.max(1, Math.min(Math.floor(limit), MARGINALIA_SEARCH_MAX_RESULTS));
  const keyInUse =
    typeof key === 'string' && key.trim() !== '' ? key.trim() : MARGINALIA_PUBLIC_KEY;

  let data: unknown;
  try {
    const response = await limiter.run(
      () =>
        axios.get(MARGINALIA_SEARCH_URL, {
          params: { query, count: maxResults },
          headers: {
            Accept: 'application/json',
            [MARGINALIA_API_KEY_HEADER]: keyInUse,
          },
          timeout: timeoutMs,
          ...(signal ? { signal } : {}),
        }),
      signal
    );
    data = response.data;
  } catch (err) {
    throw sanitise(err, signal, keyInUse === MARGINALIA_PUBLIC_KEY);
  }
  return parseResults(data, maxResults);
}