/**
 * Ollama's hosted web search (`POST <ollama.com>/api/web_search`, Bearer key).
 *
 * What is known, and from where (docs.ollama.com/capabilities/web-search,
 * read 2026-12-09, NOT yet exercised from this repository: CONFIRMATIONS C-047):
 *   - request body `{ query, max_results }`, `max_results` default 5, maximum 10;
 *   - response `{ results: [{ title, url, content }] }`, `content` a page excerpt;
 *   - the free plan allows 3 concurrent requests (ollama.com/pricing). The
 *     user's chat can run on the same account, so search keeps to 2 and leaves
 *     one slot for chat.
 *
 * SECRETS. Every failure leaves this module as a fresh `Error` built from the
 * status code and the server's own `error` string. An axios error is never
 * passed on: it carries the request headers, `Authorization: Bearer <key>`
 * included, and `WebSearchTool` keeps the error it catches (`cause`) and may
 * rethrow it into a tool result, a log or a debug dump.
 */

import axios from 'axios';

import type { ProviderConfig } from '@/types/chatConfig';

import {
  SearchEngineRequestError,
  SearchEngineUnavailableError,
} from '@/tools/web/searchEngineErrors';
import { ConcurrencyLimiter } from '@/util/concurrencyLimiter';

/** Ollama's own cap on `max_results`. */
export const OLLAMA_SEARCH_MAX_RESULTS = 10;

/** One search request must answer within this long. Not the page-compaction timeout. */
export const OLLAMA_SEARCH_TIMEOUT_MS = 30_000;

/**
 * How much of a result's `content` is kept as the snippet.
 *
 * IDEA, NOT BUILT (owner's decision, 2026-12-09: leave it for now): Ollama's
 * `content` is the WHOLE page text (3,894 to 134,880 characters in the one live
 * call, CONFIRMATIONS C-047), yet `WebSearchTool` downloads each result page
 * again. Using `content` as the page text would save a download per result and
 * avoid pages that block our fetch, but it changes how page text is cut or
 * summarised (`fetchAndExtractText`, the page cache, `perPageCharLimit`). Worth
 * reconsidering if another search provider also returns full page content: see
 * "Ideas not built" in docs/WEB_SEARCH_CAPTCHA_FINDINGS.md.
 */
export const OLLAMA_SNIPPET_MAX_CHARS = 500;

/** Search requests in flight at once, process-wide (the free plan allows 3 in all). */
export const OLLAMA_SEARCH_MAX_CONCURRENT = 2;

/** Longest piece of the server's error text that is repeated back. */
const ERROR_TEXT_MAX_CHARS = 200;

export interface OllamaSearchTarget {
  /** Origin of the Ollama server, no trailing slash (for example `https://ollama.com`). */
  baseUrl: string;
  apiKey: string;
}

export interface OllamaSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export const ollamaSearchLimiter = new ConcurrencyLimiter(OLLAMA_SEARCH_MAX_CONCURRENT);

function isOllamaCloudHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'ollama.com' || host.endsWith('.ollama.com');
  } catch {
    return false;
  }
}

/**
 * The provider whose key Ollama search uses: the first one on `ollama.com`
 * that has a key. Found by ADDRESS, never by id or name (the owner's provider
 * is called "Ollama Cloud" today and was `ollama-home` in older notes). A local
 * Ollama is not used: nothing verified says it serves this endpoint.
 */
export function findOllamaSearchTarget(
  providers: readonly ProviderConfig[] | undefined
): OllamaSearchTarget | undefined {
  for (const p of providers ?? []) {
    if (typeof p.apiKey === 'string' && p.apiKey.trim() !== '' && isOllamaCloudHost(p.baseUrl)) {
      return { baseUrl: p.baseUrl.trim().replace(/\/+$/, ''), apiKey: p.apiKey.trim() };
    }
  }
  return undefined;
}

function serverMessage(data: unknown): string {
  const text =
    typeof data === 'object' && data !== null && 'error' in data
      ? (data as { error: unknown }).error
      : undefined;
  return typeof text === 'string' ? text.slice(0, ERROR_TEXT_MAX_CHARS) : '';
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
      return new SearchEngineRequestError(`Ollama web search could not be reached (${reason}).`);
    }
    const detail = serverMessage(err.response?.data);
    const meaning =
      status === 401 || status === 403
        ? 'the API key was refused'
        : status === 429
          ? 'the rate limit or the free allowance was reached'
          : status === 402
            ? 'the account has no credit'
            : 'the request failed';
    return new SearchEngineRequestError(
      `Ollama web search answered HTTP ${status}: ${meaning}${detail ? ` (${detail})` : ''}.`,
      status
    );
  }
  return new SearchEngineRequestError('Ollama web search failed unexpectedly.');
}

function parseResults(data: unknown, limit: number): OllamaSearchResult[] {
  const raw =
    typeof data === 'object' && data !== null ? (data as { results?: unknown }).results : undefined;
  if (!Array.isArray(raw)) {
    throw new SearchEngineRequestError(
      'Ollama web search answered, but the reply had no results list.'
    );
  }
  const results: OllamaSearchResult[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const { title, url, content } = item as Record<string, unknown>;
    if (typeof url !== 'string' || url.trim() === '') continue;
    results.push({
      title: typeof title === 'string' && title.trim() !== '' ? title.trim() : url,
      url: url.trim(),
      snippet: typeof content === 'string' ? content.trim().slice(0, OLLAMA_SNIPPET_MAX_CHARS) : '',
    });
    if (results.length >= limit) break;
  }
  return results;
}

export interface OllamaSearchOptions {
  signal?: AbortSignal;
  /** Replaceable for tests. */
  limiter?: ConcurrencyLimiter;
  timeoutMs?: number;
}

/** Search once. `limit` above Ollama's maximum of 10 is lowered to it. */
export async function searchOllama(
  target: OllamaSearchTarget | undefined,
  query: string,
  limit: number,
  options: OllamaSearchOptions = {}
): Promise<OllamaSearchResult[]> {
  if (!target) {
    throw new SearchEngineUnavailableError(
      'Ollama web search needs a provider on ollama.com with an API key (add one under Providers in Settings).'
    );
  }
  const { signal, limiter = ollamaSearchLimiter, timeoutMs = OLLAMA_SEARCH_TIMEOUT_MS } = options;
  const maxResults = Math.max(1, Math.min(Math.floor(limit), OLLAMA_SEARCH_MAX_RESULTS));

  let data: unknown;
  try {
    const response = await limiter.run(
      () =>
        axios.post(
          `${target.baseUrl}/api/web_search`,
          { query, max_results: maxResults },
          {
            headers: {
              Authorization: `Bearer ${target.apiKey}`,
              'Content-Type': 'application/json',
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
