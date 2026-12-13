/**
 * Tavily's search API (`POST https://api.tavily.com/search`).
 *
 * Two ways to call it, one code path:
 *   - KEYLESS: send `X-Tavily-Access-Mode: keyless` and no credential at all.
 *     No account, no key, nothing to store; rate-limited per network address.
 *     This is the default here, so the engine works on a fresh install.
 *   - WITH A KEY: `Authorization: Bearer tvly-…`. A free account is 1,000
 *     credits a month (a basic search is 1 credit, so 1,000 searches), then
 *     $0.008 a credit. The key is read from `TAVILY_API_KEY` in the
 *     environment on the SERVER, once per request, and is never put in
 *     `config.json` — C-048: `GET /api/config` returns the whole config,
 *     keys included, so a key there would be readable from the browser.
 *
 * MEASURED 2026-12-12 (keyless, from this machine; CONFIRMATIONS C-050):
 *   - 20 requests one after another, no delay: all HTTP 200, ~0.85 req/s
 *     (the answers themselves take 0.8–2.0 s).
 *   - Bursts of 5, 10, 20 and then 50 in parallel: every one a 200.
 *   - After about 130 requests inside an hour: HTTP 429, `retry-after: 63`,
 *     body `{"error":{"code":"hourly_cap_reached","message":…}}`.
 *   - One request after ~70 s of quiet: 200 again.
 * So the limit is an HOURLY allowance, not a per-second rate, and it says so
 * with a `retry-after` header. That is why this module paces nothing (unlike
 * DuckDuckGo, which needs `duckDuckGoPacer`): the only limiter here is
 * concurrency, to stop one call opening dozens of sockets at once.
 *
 * SECRETS. Every failure leaves this module as a fresh `Error` built from the
 * status code and the server's own message. An axios error is never passed
 * on: it carries the request headers, `Authorization` included, and
 * `WebSearchTool` keeps the error it catches (`cause`) and may rethrow it
 * into a tool result, a log or a debug dump.
 */

import axios from 'axios';

import { SearchEngineRequestError } from '@/tools/web/searchEngineErrors';
import { ConcurrencyLimiter } from '@/util/concurrencyLimiter';

export const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';

/** Tavily's own cap on `max_results`. */
export const TAVILY_SEARCH_MAX_RESULTS = 20;

/** One search request must answer within this long. */
export const TAVILY_SEARCH_TIMEOUT_MS = 30_000;

/**
 * Results kept as the snippet. Tavily's `content` is a chunk of page text
 * (about 1.1 KB per result in the one live call behind C-050), not a
 * one-sentence description, so it is cut like Ollama's.
 */
export const TAVILY_SNIPPET_MAX_CHARS = 500;

/** Search requests in flight at once, process-wide. Measured: 50 parallel is fine. */
export const TAVILY_SEARCH_MAX_CONCURRENT = 4;

/** The header that switches on keyless mode. Presence is the whole switch. */
export const TAVILY_KEYLESS_HEADER = 'X-Tavily-Access-Mode';

/** The environment variable holding an optional API key. Never `config.json`. */
export const TAVILY_API_KEY_ENV = 'TAVILY_API_KEY';

/** Longest piece of the server's error text that is repeated back. */
const ERROR_TEXT_MAX_CHARS = 200;

export interface TavilySearchResult {
  title: string;
  url: string;
  snippet: string;
}

export const tavilySearchLimiter = new ConcurrencyLimiter(TAVILY_SEARCH_MAX_CONCURRENT);

/**
 * The optional key, from the environment. Absent, blank or whitespace means
 * keyless mode: the engine still works, on the shared hourly allowance.
 */
export function tavilyKeyFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): string | undefined {
  const raw = env[TAVILY_API_KEY_ENV];
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined;
}

/** Tavily's error body is `{ error: { code, message } }`, not a bare string. */
function serverError(data: unknown): { code: string; message: string } {
  const err =
    typeof data === 'object' && data !== null ? (data as { error?: unknown }).error : undefined;
  if (typeof err !== 'object' || err === null) return { code: '', message: '' };
  const { code, message } = err as { code?: unknown; message?: unknown };
  return {
    code: typeof code === 'string' ? code : '',
    message: typeof message === 'string' ? message.slice(0, ERROR_TEXT_MAX_CHARS) : '',
  };
}

/** `retry-after` is seconds here (Tavily sends `63`), but tolerate a date. */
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
      return new SearchEngineRequestError(`Tavily could not be reached (${reason}).`);
    }
    const { code, message } = serverError(err.response?.data);
    const detail = message ? ` (${message})` : '';

    // The one failure with a number worth acting on: keyless mode's hourly cap.
    if (status === 429 && code === 'hourly_cap_reached') {
      const wait = retryAfterSeconds(err.response?.headers);
      return new SearchEngineRequestError(
        `Tavily's free hourly allowance is used up (keyless mode)${
          wait === undefined ? '' : `; it resets in about ${wait} s`
        }. Set ${TAVILY_API_KEY_ENV} to use your own free account, or retry later.`,
        429
      );
    }

    const meaning =
      status === 401 || status === 403
        ? keyless
          ? 'keyless mode was refused'
          : `the API key was refused (check ${TAVILY_API_KEY_ENV})`
        : status === 429
          ? 'the rate limit or the free allowance was reached'
          : 'the request failed';
    return new SearchEngineRequestError(
      `Tavily answered HTTP ${status}: ${meaning}${detail}.`,
      status
    );
  }
  return new SearchEngineRequestError('Tavily search failed unexpectedly.');
}

function parseResults(data: unknown, limit: number): TavilySearchResult[] {
  const raw =
    typeof data === 'object' && data !== null ? (data as { results?: unknown }).results : undefined;
  if (!Array.isArray(raw)) {
    throw new SearchEngineRequestError('Tavily answered, but the reply had no results list.');
  }
  const results: TavilySearchResult[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const { title, url, content } = item as Record<string, unknown>;
    if (typeof url !== 'string' || url.trim() === '') continue;
    results.push({
      title: typeof title === 'string' && title.trim() !== '' ? title.trim() : url,
      url: url.trim(),
      snippet: typeof content === 'string' ? content.trim().slice(0, TAVILY_SNIPPET_MAX_CHARS) : '',
    });
    if (results.length >= limit) break;
  }
  return results;
}

export interface TavilySearchOptions {
  signal?: AbortSignal;
  /** Replaceable for tests. */
  limiter?: ConcurrencyLimiter;
  timeoutMs?: number;
}

/**
 * Search once. `key` comes from the caller (the server resolves it from the
 * environment); absent means keyless mode, which always works.
 *
 * `limit` above Tavily's maximum of 20 is lowered to it.
 */
export async function searchTavily(
  key: string | undefined,
  query: string,
  limit: number,
  options: TavilySearchOptions = {}
): Promise<TavilySearchResult[]> {
  const { signal, limiter = tavilySearchLimiter, timeoutMs = TAVILY_SEARCH_TIMEOUT_MS } = options;
  const maxResults = Math.max(1, Math.min(Math.floor(limit), TAVILY_SEARCH_MAX_RESULTS));
  const keyless = key === undefined;

  let data: unknown;
  try {
    const response = await limiter.run(
      () =>
        axios.post(
          TAVILY_SEARCH_URL,
          // `basic` on purpose: 1 credit per search, so the free 1,000 credits
          // are 1,000 searches. `advanced` would cost 2.
          { query, max_results: maxResults, search_depth: 'basic' },
          {
            headers: {
              'Content-Type': 'application/json',
              ...(keyless
                ? { [TAVILY_KEYLESS_HEADER]: 'keyless' }
                : { Authorization: `Bearer ${key}` }),
            },
            timeout: timeoutMs,
            ...(signal ? { signal } : {}),
          }
        ),
      signal
    );
    data = response.data;
  } catch (err) {
    throw sanitise(err, signal, keyless);
  }
  return parseResults(data, maxResults);
}
