import axios, { type AxiosResponse } from 'axios';
import * as cheerio from 'cheerio';

import type { LlmRequestContext } from '@/services/llm';
import type { ToolOutputSink } from '@/tools/toolOutput';
import type { ToolSchema } from '@/tools/tools';
import type { ExtractedLink } from '@/tools/web/linkExtractor';

import {
  DEFAULT_WEB_REQUEST_TIMEOUT_MS,
  DEFAULT_WEB_SEARCH_PARALLEL_PAGE_FETCHES,
  WEB_SEARCH_PAGE_CACHE_TTL_MS,
} from '@/constants';
import {
  activeSearchEngines,
  type SearchEngineId,
  searchEngineLabel,
} from '@/services/searchEngineCatalog';
import { searchFreeSerp } from '@/tools/web/freeserpSearch';
import { cleanText, fetchAndExtract } from '@/tools/web/htmlExtractor';
import { searchKeenable } from '@/tools/web/keenableSearch';
import { searchMarginalia } from '@/tools/web/marginaliaSearch';
import { searchMwmbl } from '@/tools/web/mwmblSearch';
import { type OllamaSearchTarget, searchOllama } from '@/tools/web/ollamaSearch';
import { buildPageCacheKey, type PageCache, webSearchPageCache } from '@/tools/web/pageCache';
import { BrowserPool, DEFAULT_USER_AGENT } from '@/tools/web/playwrightRenderer';
import { duckDuckGoPacer, type RequestPacer } from '@/tools/web/requestPacer';
import { SearchBlockedError } from '@/tools/web/searchBlockedError';
import {
  type EngineFailure,
  SearchEnginesFailedError,
  SearchEngineUnavailableError,
} from '@/tools/web/searchEngineErrors';
import { searchTavily } from '@/tools/web/tavilySearch';
import { ConcurrencyLimiter } from '@/util/concurrencyLimiter';

export const webSearchToolSchema: ToolSchema = {
  name: 'web_search',
  description:
    'USE WEB SEARCH PROACTIVELY — it is your best friend for any task that needs more information, updated facts, or real documentation. ' +
    'Use it whenever you could benefit from more context, not just when explicitly asked. ' +
    'Good reasons to search: you are stuck and need ideas, documentation might be outdated, ' +
    'you need to verify something that has likely changed, you want up-to-date information, ' +
    'or you are about to make a decision with imperfect knowledge. ' +
    'Do not rely solely on your training knowledge — web search gives you the live web. ' +
    'When using search results, ALWAYS cite the full URL inline immediately after the relevant sentence(s). ' +
    'Do NOT use generic "result_N" placeholders. ' +
    'Use use_playwright=true for JavaScript-heavy pages (SPAs, sites requiring client-side rendering) where standard fetching misses content. ' +
    "A page longer than the user's per-page character limit is replaced by a summary written by a model (or, if that fails, cut to its first characters); a note under the page says which. " +
    `A page already fetched by web_search in the last ${Math.round(WEB_SEARCH_PAGE_CACHE_TTL_MS / 60_000)} minutes may come from a cache, and a note says so. ` +
    'For the exact, complete text of a page, call fetch_url with its URL.',
  parameters: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description:
          'User request text for deriving search queries if explicit queries are not supplied. The whole text is searched as one query, and it is also split at line breaks, sentence punctuation, commas, semicolons, "and" and "or" into further queries (up to the query limit).',
      },
      queries: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional list of explicit search queries to run. Identical queries are run once. Queries beyond the query limit (see max_queries) are not run; the result lists them under queries_not_run.',
      },
      max_queries: {
        type: 'number',
        description:
          "Maximum number of queries to run for this call, 1 to 10. When left out, the user's configured limit is used (3 unless they changed it in Settings); the result reports the limit used as query_limit.",
      },
      use_playwright: {
        type: 'boolean',
        description:
          'When true, uses a real browser (Playwright) to render each result page before extracting text. This is useful for JavaScript-heavy pages, SPAs, or sites that require client-side rendering. May be slower but provides more complete content extraction.',
      },
    },
    required: [],
  },
};

const DUCKDUCKGO_HTML_SEARCH_URL = 'https://html.duckduckgo.com/html/';
const DDG_REGION = 'wt-wt'; // All regions

/**
 * Human-readable names for DuckDuckGo's internal form parameters.
 *
 * DDG's HTML search endpoint uses cryptic single-letter / abbreviated field
 * names in its POST body.  These constants map each one to a self-documenting
 * name so the intent is clear at the call site.  The wire format is unchanged.
 *
 * References:
 *   - https://docs.searxng.org/dev/engines/online/duckduckgo.html
 *   - https://github.com/deedy5/duckduckgo_search
 */
const DDG = {
  PARAM: {
    /** Search query string */
    QUERY: 'q',
    /** "Beginning" — empty string for first page; omitted on subsequent pages */
    BEGINNING: 'b',
    /** Validation Query Digest — anti-bot token required for pagination */
    VALIDATION_TOKEN: 'vqd',
    /** Search offset for pagination (page 2 = 10, page 3+ = 10 + (n-2)*15) */
    OFFSET: 's',
    /** Display count — always offset + 1 */
    DISPLAY_COUNT: 'dc',
    /** Continuation params from previous page response */
    NEXT_PARAMS: 'nextParams',
    /** Backend identifier ("d.js" = web search) */
    API_ENDPOINT: 'api',
    /** Output format ("json") */
    OUTPUT_FORMAT: 'o',
    /** Version indicator ("l") */
    VERSION: 'v',
    /** Region / keyboard language code */
    REGION: 'kl',
  } as const,
  /** Web search backend */
  API_WEB_SEARCH: 'd.js',
  /** JSON output format */
  OUTPUT_JSON: 'json',
  /** Latest version indicator */
  VERSION_LATEST: 'l',
  /** All regions (worldwide) */
  REGION_WORLDWIDE: 'wt-wt',
} as const;

export interface WebSearchSettings {
  maxQueries: number;
  resultsPerQuery: number;
  requestTimeoutMs: number;
  perPageCharLimit: number;
  baseUrl: string; // Required - always from config
  compactionModel: string;
  /**
   * Resolved context for content-compaction LLM calls. When present, this
   * takes precedence over the legacy provider/baseUrl/apiKey fields below.
   */
  compactionLlmRequestContext?: LlmRequestContext;
  /**
   * Legacy provider fields used to build a compaction context when the
   * resolved context above is absent. Without a provider, the compactor
   * defaults to Ollama and POSTs to `${baseUrl}/api/chat`, which 404s on
   * OpenAI-compatible endpoints (Airia, LM Studio, vLLM, …).
   */
  provider?: 'ollama' | 'openai-compatible';
  /**
   * Optional Bearer token for OpenAI-compatible providers. Must match
   * the Authorization header used by the main LLM call in this request.
   */
  apiKey?: string;
  /**
   * The user's search engines, in the order to try them, and the ones that are
   * switched off (`webSearch.engineOrder` / `disabledEngines`; see
   * `searchEngineCatalog.ts`). Absent means the default order.
   */
  engineOrder?: readonly string[];
  disabledEngines?: readonly string[];
  /**
   * Where and with which key Ollama web search is called. Resolved on the
   * SERVER from the saved providers for each request and never sent to the
   * page; absent when no provider on ollama.com has a key.
   */
  ollamaSearch?: OllamaSearchTarget;
  /**
   * Optional Tavily API key, read on the SERVER from `TAVILY_API_KEY` for each
   * request. Never written to `config.json` (C-048) and never sent to the page
   * (a hand-edited file is still returned by `GET /api/config`).
   * Absent means Tavily's keyless mode, which needs no credential at all.
   */
  tavilyKey?: string;
  /**
   * Optional Mwmbl API key, read on the SERVER from `MWMBL_API_KEY` for each
   * request. Never written to `config.json` (C-048) and never sent to the page —
   * though a hand-edited file could still add one, and `GET /api/config` returns
   * the file as it finds it. Absent means the anonymous tier.
   */
  mwmblKey?: string;
  /**
   * Optional Marginalia API key, read on the SERVER from `MARGINALIA_API_KEY`
   * for each request (via `marginaliaKeyFromEnv`, which falls back to the shared
   * `public` key). Never written to `config.json` (C-048) and never sent to the
   * page. Unlike a key-required engine, an absent value here is NOT an error:
   * the engine is always tryable on the shared quota.
   */
  marginaliaKey?: string;
  output?: ToolOutputSink;
}

/** The queries a call will run, and what became of the ones that will not. */
export interface QueryPlan {
  queries: string[];
  /** Where the queries came from: the model's own list, or the prompt text. */
  source: 'explicit' | 'prompt';
  /** Explicit queries that were identical to an earlier one. */
  duplicatesRemoved: string[];
  /** Explicit queries over the query limit, so not run. */
  notRun: string[];
}

/** The result lines that say what happened to the requested queries. */
export function describeQueryPlan(plan: QueryPlan, limit: number): string[] {
  const lines: string[] = [];
  if (plan.source === 'prompt') {
    lines.push('queries_derived_from_prompt: true');
  }
  if (plan.duplicatesRemoved.length > 0) {
    lines.push(`duplicate_queries_removed: ${JSON.stringify(plan.duplicatesRemoved)}`);
  }
  if (plan.notRun.length > 0) {
    lines.push(
      `queries_not_run (over the limit of ${limit}): ${JSON.stringify(plan.notRun)}`,
      'To run them, search again with just these, or raise max_queries.'
    );
  }
  return lines;
}

export interface WebSearchToolArgs {
  prompt?: string;
  queries?: string[];
  max_queries?: number;
  use_playwright?: boolean;
}

interface DuckDuckGoResult {
  title: string;
  url: string;
  snippet: string;
}

interface ExtractedPage {
  url: string;
  finalUrl: string;
  title: string;
  snippet: string;
  text: string;
  links: ExtractedLink[];
  usedPlaywright?: boolean;
  /** Set when the page came from the `web_search` cache: how old that copy is. */
  cachedAgeMs?: number;
}

/** What one query produced: its pages, or why it produced none. */
interface QueryOutcome {
  query: string;
  pages: ExtractedPage[];
  /** Set when the search itself failed (not when it simply found nothing). */
  error?: { message: string; cause: unknown };
}

/** The limits one `run()` shares across all of its queries. */
interface RunLimiters {
  pages: ConcurrencyLimiter;
}

export interface WebSearchOptions {
  settings: WebSearchSettings;
  onProgress?: (message: string) => void;
  /** Replaceable for tests; defaults to the process-wide `webSearchPageCache`. */
  pageCache?: PageCache;
  /**
   * Paces every DuckDuckGo request. Replaceable for tests; defaults to the
   * process-wide `duckDuckGoPacer`, so all calls in every conversation share
   * ONE queue.
   */
  searchPacer?: RequestPacer;
}

/** "45 s", "4 min": how old a cached copy is, for the note the model reads. */
function formatAge(ageMs: number): string {
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  return seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}

function clampToPositiveInt(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

function parseDuckDuckGoRedirect(href: string): string {
  try {
    const parsed = new URL(href, DUCKDUCKGO_HTML_SEARCH_URL);
    const uddg = parsed.searchParams.get('uddg');
    if (uddg) return decodeURIComponent(uddg);
    return parsed.href;
  } catch {
    return href;
  }
}

// Per-query VQD cache (shared across all WebSearchTool instances for the lifetime of this module)
const vqdCache = new Map<string, string>();

function isDdgCaptcha($: ReturnType<typeof cheerio.load>): boolean {
  return $('#challenge-form').length > 0;
}

export class WebSearchTool {
  private readonly settings: WebSearchSettings;
  private readonly onProgress: ((message: string) => void) | undefined;
  private readonly pageCache: PageCache;
  private readonly searchPacer: RequestPacer;
  /**
   * Shared Chromium browser for the lifetime of one `run()` call. Set in
   * `run()`, cleared in `finally`. Optional — when undefined, page
   * extraction falls back to per-call Playwright launches.
   */
  private browserPool: BrowserPool | undefined;

  constructor(options: WebSearchOptions) {
    this.settings = options.settings;
    this.onProgress = options.onProgress;
    this.pageCache = options.pageCache ?? webSearchPageCache;
    this.searchPacer = options.searchPacer ?? duckDuckGoPacer;
  }

  async run(args: WebSearchToolArgs, signal?: AbortSignal): Promise<string> {
    // Always spin up a pool. It's cheap when unused (a single object
    // allocation; Chromium itself launches lazily on first use). This
    // way, both `use_playwright: true` and the auto-fallback heuristic
    // get the shared-browser speed-up without extra branching here.
    this.browserPool = new BrowserPool();
    try {
      const effectiveMaxQueries = clampToPositiveInt(
        args.max_queries ?? this.settings.maxQueries,
        this.settings.maxQueries
      );
      const effectiveResultsPerQuery = this.settings.resultsPerQuery;

      const plan = this.planQueries(args, effectiveMaxQueries);
      const queries = plan.queries;
      if (queries.length === 0) {
        return '[Web search error: no prompt/queries were provided.]';
      }

      this.progress(
        `Web search: ${queries.length} quer${queries.length === 1 ? 'y' : 'ies'} selected.`
      );

      // The queries run IN PARALLEL: each one's pages start loading the moment
      // its own search returns. The DuckDuckGo requests themselves never run in
      // parallel: they go through ONE process-wide pacer (one at a time, with
      // a gap; DuckDuckGo answers a burst with a bot check). The page
      // downloads go to other sites and are capped across all queries, and
      // the compaction requests have their own process-wide cap.
      const limiters: RunLimiters = {
        pages: new ConcurrencyLimiter(Math.max(1, DEFAULT_WEB_SEARCH_PARALLEL_PAGE_FETCHES)),
      };
      const outcomes = await Promise.all(
        queries.map((query, queryIndex) =>
          this.runQuery(
            query,
            queryIndex,
            queries.length,
            effectiveResultsPerQuery,
            args.use_playwright,
            limiters,
            signal
          )
        )
      );
      signal?.throwIfAborted();

      // One failed query must not throw away the others' pages. When EVERY
      // query failed there is nothing to return, so the first error is raised,
      // as it was when the queries ran one after another.
      const failures = outcomes.filter((o) => o.error !== undefined);
      if (failures.length === outcomes.length) {
        throw failures[0]?.error?.cause;
      }

      // Collect every fetched source across all queries so we can emit a
      // single deduplicated, numbered SOURCES block. Numbered citations in
      // the answer reference these indices. Always emitted (the instruction
      // to cite is gated separately via RequestContext.citeSources). Built
      // here, in query order, so the numbering does not depend on which
      // query finished first.
      const querySections: string[] = [];
      const allSources: { title: string; url: string }[] = [];
      const seenSourceUrls = new Set<string>();
      for (const { query, pages, error } of outcomes) {
        if (error) {
          querySections.push(
            [`query: ${query}`, 'results: 0', `search_error: ${error.message}`].join('\n')
          );
          continue;
        }
        if (pages.length === 0) {
          querySections.push([`query: ${query}`, 'results: 0'].join('\n'));
          continue;
        }

        const resultLines: string[] = [`query: ${query}`, `results: ${pages.length}`];

        for (const [index, page] of pages.entries()) {
          const sourceUrl = page.finalUrl || page.url;
          if (sourceUrl && !seenSourceUrls.has(sourceUrl)) {
            seenSourceUrls.add(sourceUrl);
            allSources.push({ title: page.title || '(untitled)', url: sourceUrl });
          }
          const urlLines = [`result_${index + 1}_source_url: ${page.url}`];
          if (page.finalUrl !== page.url) {
            urlLines.push(`result_${index + 1}_final_url: ${page.finalUrl}`);
          }

          const linksStr =
            page.links.length > 0
              ? page.links.map((l) => `- [${l.text}](${l.url})`).join('\n')
              : '(none)';

          const methodNote =
            (page.usedPlaywright
              ? '\n[Note: This page was rendered using Playwright (browser) because use_playwright was requested.]'
              : '') +
            (page.cachedAgeMs === undefined
              ? ''
              : `\n[Note: This is a copy from the web_search cache, retrieved ${formatAge(page.cachedAgeMs)} ago. fetch_url always reads the live page.]`);

          resultLines.push(
            [
              `result_${index + 1}_title: ${page.title || '(untitled)'}`,
              ...urlLines,
              `result_${index + 1}_snippet: ${page.snippet || '(none)'}`,
              `result_${index + 1}_text:\n${page.text || '(no extractable text)'}${methodNote}`,
              `result_${index + 1}_links:\n${linksStr}`,
            ].join('\n')
          );
        }

        querySections.push(resultLines.join('\n\n'));
      }

      this.progress('Web search: completed.');
      const sourcesBlock =
        allSources.length > 0
          ? `\nSOURCES (use these exact numbers and real URLs when citing; do not invent URLs):\n${allSources
              .map((s, i) => `[${i + 1}] ${s.title} — ${s.url}`)
              .join('\n')}`
          : '';
      return [
        'web_search_results:',
        'REMINDER: When citing these results, use the REAL URLs (e.g. https://example.com) immediately after the relevant text. Do NOT use result_N placeholders or special tags.',
        `queries_used: ${queries.length}`,
        `query_limit: ${effectiveMaxQueries}`,
        ...describeQueryPlan(plan, effectiveMaxQueries),
        `results_per_query: ${effectiveResultsPerQuery}`,
        '',
        querySections.join('\n\n---\n\n'),
        sourcesBlock,
      ].join('\n');
    } finally {
      // Idempotent — Chromium may never have launched (no pages needed it).
      await this.browserPool?.close();
      this.browserPool = undefined;
    }
  }

  private progress(message: string): void {
    if (this.onProgress) this.onProgress(message);
  }

  /**
   * One query's whole pipeline: (staggered) search, then its pages. A search
   * failure is returned as data so sibling queries keep going; an abort is
   * not a failure and is rethrown.
   */
  private async runQuery(
    query: string,
    queryIndex: number,
    totalQueries: number,
    resultsPerQuery: number,
    usePlaywright: boolean | undefined,
    limiters: RunLimiters,
    signal: AbortSignal | undefined
  ): Promise<QueryOutcome> {
    try {
      this.progress(`Web search: searching (${queryIndex + 1}/${totalQueries}) for "${query}"...`);
      const searchResults = await this.fetchSearchResults(query, resultsPerQuery, signal);
      if (searchResults.length === 0) {
        return { query, pages: [] };
      }

      const fetched = await this.fetchPagesWithConcurrency(
        searchResults,
        queryIndex,
        totalQueries,
        usePlaywright,
        limiters.pages,
        signal
      );
      return { query, pages: fetched.filter((p): p is ExtractedPage => p !== null) };
    } catch (err) {
      if (signal?.aborted) throw err;
      return {
        query,
        pages: [],
        error: { message: err instanceof Error ? err.message : String(err), cause: err },
      };
    }
  }

  private planQueries(args: WebSearchToolArgs, maxQueries: number): QueryPlan {
    const provided = (args.queries ?? []).map((q) => q.trim()).filter((q) => q.length > 0);

    if (provided.length > 0) {
      const unique = [...new Set(provided)];
      const duplicates = provided.filter((query, index) => provided.indexOf(query) !== index);
      return {
        queries: unique.slice(0, maxQueries),
        source: 'explicit',
        duplicatesRemoved: [...new Set(duplicates)],
        notRun: unique.slice(maxQueries),
      };
    }

    const derived = this.deriveQueriesFromPrompt(args, maxQueries);
    return { queries: derived, source: 'prompt', duplicatesRemoved: [], notRun: [] };
  }

  private deriveQueriesFromPrompt(args: WebSearchToolArgs, maxQueries: number): string[] {
    const prompt = (args.prompt ?? '').trim();
    if (!prompt) return [];

    const baseCandidates = prompt
      .split(/\n|[!.?]| and | or |;|,/g)
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0);

    const candidates = new Set<string>();
    if (prompt.length > 0) candidates.add(prompt);
    for (const candidate of baseCandidates) {
      if (candidates.size >= maxQueries) break;
      candidates.add(candidate);
    }

    return [...candidates].slice(0, maxQueries);
  }

  private parseResultsFromPage(
    $: ReturnType<typeof cheerio.load>,
    results: DuckDuckGoResult[],
    limit: number
  ): number {
    const seen = new Set(results.map((r) => r.url));
    let added = 0;

    // Try the newer DDG HTML structure first (div#links > div.web-result),
    // then fall back to the legacy .result selector.
    const newerResults = $('div#links div.web-result');
    const resultElements = newerResults.length > 0 ? newerResults : $('.result');

    resultElements.each((_, element) => {
      if (results.length >= limit) return;

      // Newer structure: h2 a for title, .result__snippet for snippet
      let link = $(element).find('h2 a').first();
      if (link.length === 0) {
        link = $(element).find('a.result__a').first();
      }
      const title = cleanText(link.text());
      const href = link.attr('href') ?? '';

      let snippetEl = $(element).find('a.result__snippet').first();
      if (snippetEl.length === 0) {
        snippetEl = $(element).find('.result__snippet').first();
      }
      const snippet = cleanText(snippetEl.text());

      if (!href || !title) return;

      const url = parseDuckDuckGoRedirect(href);
      if (!/^https?:\/\//i.test(url)) return;
      if (seen.has(url)) return;

      seen.add(url);
      results.push({ title, url, snippet });
      added++;
    });

    return added;
  }

  /**
   * The ONE way a request reaches DuckDuckGo: through the shared pacer, so
   * first pages and pagination of every query, in every call, take turns.
   */
  private postToDuckDuckGo(
    body: string,
    headers: Record<string, string>,
    signal: AbortSignal | undefined
  ): Promise<AxiosResponse<string>> {
    return this.searchPacer.run(
      () =>
        axios.post<string>(DUCKDUCKGO_HTML_SEARCH_URL, body, {
          timeout: DEFAULT_WEB_REQUEST_TIMEOUT_MS,
          headers,
          responseType: 'text',
          ...(signal ? { signal } : {}),
        }),
      signal
    );
  }

  /**
   * Search with the user's engines IN THEIR ORDER (Settings, `webSearch.engineOrder`
   * minus `disabledEngines`) and return the first answer.
   *
   * Moves on to the next engine when one FAILS: a bot check, a refused key, a
   * rate limit, a network error, or an engine with no key set up. It does NOT
   * move on when an engine answers with an empty list: that is an answer
   * ("nothing found"), and asking again elsewhere would send the same query to
   * a second company for no reason. A cancel stops the whole search.
   *
   * When only one engine was tried, its own error is thrown unchanged (so a bot
   * check stays a `SearchBlockedError`). When several were tried, the error
   * names each.
   */
  private async fetchSearchResults(
    query: string,
    limit: number,
    signal?: AbortSignal
  ): Promise<DuckDuckGoResult[]> {
    const engines = activeSearchEngines(this.settings.engineOrder, this.settings.disabledEngines);
    if (engines.length === 0) {
      throw new SearchEngineUnavailableError(
        'No search engine is enabled. Turn one on under Settings, Web Search: Search Engines.'
      );
    }

    const failures: EngineFailure[] = [];
    const skipped: EngineFailure[] = [];
    for (const [index, id] of engines.entries()) {
      const label = searchEngineLabel(id);
      try {
        const results = await this.searchWithEngine(id, query, limit, signal);
        if (index > 0) {
          this.progress(`Web search: ${label} answered "${query}" (${results.length} results).`);
        }
        return results;
      } catch (err) {
        if (signal?.aborted) throw err;
        (err instanceof SearchEngineUnavailableError ? skipped : failures).push({
          engine: label,
          error: err,
        });
        const next = engines[index + 1];
        this.progress(
          `Web search: ${label} did not answer "${query}" (${err instanceof Error ? err.message : String(err)})${
            next ? ` Trying ${searchEngineLabel(next)} next.` : ''
          }`
        );
      }
    }

    // Engines with nothing set up are not failed searches; they only explain why
    // there was nowhere to go.
    if (failures.length === 0) {
      throw new SearchEngineUnavailableError(
        `No search engine could be used. ${skipped
          .map(
            (f) => `${f.engine}: ${f.error instanceof Error ? f.error.message : String(f.error)}`
          )
          .join(' ')}`
      );
    }
    if (failures.length === 1 && failures[0]) throw failures[0].error;
    throw new SearchEnginesFailedError(failures);
  }

  /** One engine, one query. The switch is the ONLY place that knows which engines exist. */
  private searchWithEngine(
    id: SearchEngineId,
    query: string,
    limit: number,
    signal: AbortSignal | undefined
  ): Promise<DuckDuckGoResult[]> {
    switch (id) {
      case 'duckduckgo': {
        return this.searchDuckDuckGo(query, limit, signal);
      }
      case 'ollama': {
        return searchOllama(this.settings.ollamaSearch, query, limit, {
          ...(signal ? { signal } : {}),
        });
      }
      case 'tavily': {
        return searchTavily(this.settings.tavilyKey, query, limit, {
          ...(signal ? { signal } : {}),
        });
      }
      case 'keenable': {
        return searchKeenable(query, limit, {
          ...(signal ? { signal } : {}),
        });
      }
      case 'mwmbl': {
        return searchMwmbl(this.settings.mwmblKey, query, limit, {
          ...(signal ? { signal } : {}),
        });
      }
      case 'marginalia': {
        return searchMarginalia(this.settings.marginaliaKey, query, limit, {
          ...(signal ? { signal } : {}),
        });
      }
      case 'freeserp': {
        return searchFreeSerp(query, limit, {
          ...(signal ? { signal } : {}),
        });
      }
    }
  }

  private async searchDuckDuckGo(
    query: string,
    limit: number,
    signal?: AbortSignal
  ): Promise<DuckDuckGoResult[]> {
    const results: DuckDuckGoResult[] = [];

    const commonHeaders: Record<string, string> = {
      'User-Agent': DEFAULT_USER_AGENT,
      Accept: 'text/html,application/xhtml+xml',
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: DUCKDUCKGO_HTML_SEARCH_URL,
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-User': '?1',
    };

    // First page via POST (DDG HTML endpoint expects POST even for the intro page)
    const firstPageData = new URLSearchParams({
      [DDG.PARAM.QUERY]: query,
      [DDG.PARAM.BEGINNING]: '',
      [DDG.PARAM.REGION]: DDG_REGION,
    }).toString();

    const firstResponse = await this.postToDuckDuckGo(firstPageData, commonHeaders, signal);

    const $first = cheerio.load(firstResponse.data);

    // Check for CAPTCHA before anything else. This is a BLOCK, not "no
    // results": throw, so `runQuery` records a `search_error` the model reads.
    // (Returning an empty list made the tool say `results: 0`, and every agent
    // concluded the search backend was broken.)
    if (isDdgCaptcha($first)) {
      this.progress(
        `Web search: DuckDuckGo returned a CAPTCHA challenge for "${query}" — the search is blocked.`
      );
      throw new SearchBlockedError('DuckDuckGo');
    }

    this.parseResultsFromPage($first, results, limit);

    if (results.length >= limit) return results;

    // Extract vqd token from the first page (try multiple selectors)
    let vqd = ($first('input[name="vqd"]').first().val() as string | undefined) ?? '';
    if (!vqd) {
      // Try extracting from a script or link tag as a fallback
      const vqdMatch = firstResponse.data.match(/vqd=([^\s"&']+)/);
      if (vqdMatch && vqdMatch[1]) {
        vqd = vqdMatch[1];
      }
    }
    if (!vqd) {
      this.progress(
        `Web search: could not extract vqd token for "${query}" — pagination unavailable.`
      );
      return results;
    }

    // Cache the vqd token for this query
    vqdCache.set(query, vqd);

    // Subsequent pages via POST with proper offset stepping.
    // DDG page 2 offset=10, page 3+ offset=10+(pageNum-2)*15
    let pageNum = 2;
    while (results.length < limit) {
      const offset = pageNum === 2 ? 10 : 10 + (pageNum - 2) * 15;
      const pageData = new URLSearchParams({
        [DDG.PARAM.QUERY]: query,
        [DDG.PARAM.VALIDATION_TOKEN]: vqd,
        [DDG.PARAM.OFFSET]: String(offset),
        [DDG.PARAM.DISPLAY_COUNT]: String(offset + 1),
        [DDG.PARAM.NEXT_PARAMS]: '',
        [DDG.PARAM.API_ENDPOINT]: DDG.API_WEB_SEARCH,
        [DDG.PARAM.OUTPUT_FORMAT]: DDG.OUTPUT_JSON,
        [DDG.PARAM.VERSION]: DDG.VERSION_LATEST,
        [DDG.PARAM.REGION]: DDG_REGION,
      }).toString();

      let pageResponse;
      try {
        pageResponse = await this.postToDuckDuckGo(pageData, commonHeaders, signal);
      } catch (err) {
        // If we get a 403 or network error, stop paginating
        this.progress(
          `Web search: pagination request failed for page ${pageNum} (${err instanceof Error ? err.message : String(err)})`
        );
        break;
      }

      const $page = cheerio.load(pageResponse.data);

      if (isDdgCaptcha($page)) {
        this.progress(`Web search: DuckDuckGo CAPTCHA on page ${pageNum} — stopping pagination.`);
        break;
      }

      // Also update vqd from this page if present (may rotate)
      const freshVqd = ($page('input[name="vqd"]').first().val() as string | undefined) ?? '';
      if (freshVqd) {
        vqd = freshVqd;
        vqdCache.set(query, vqd);
      }

      const added = this.parseResultsFromPage($page, results, limit);
      if (added === 0) break; // No more results available

      pageNum++;
    }

    return results;
  }

  /**
   * Fetch and extract text for every result of one query, through the limiter
   * shared by ALL of the run's queries (so at most
   * DEFAULT_WEB_SEARCH_PARALLEL_PAGE_FETCHES pages are in flight in total).
   * Returns results in the same order as `results`; failed fetches are
   * returned as null so callers can drop them.
   */
  private async fetchPagesWithConcurrency(
    results: DuckDuckGoResult[],
    queryIndex: number,
    totalQueries: number,
    usePlaywright: boolean | undefined,
    limiter: ConcurrencyLimiter,
    signal: AbortSignal | undefined
  ): Promise<(ExtractedPage | null)[]> {
    // Each task is queued at once but starts only when the limiter gives it a
    // slot. (It used to be started here, before any worker ran, which made the
    // cap a no-op.) A task swallows its own fetch errors and resolves with an
    // ExtractedPage; only an abort while waiting for a slot rejects.
    return Promise.all(
      results.map((result, index) =>
        limiter.run(() => {
          this.progress(
            `Web search: loading page ${index + 1}/${results.length} for query ${queryIndex + 1}/${totalQueries}...`
          );
          return this.fetchAndExtractText(result, usePlaywright, signal);
        }, signal)
      )
    );
  }

  private async fetchAndExtractText(
    result: DuckDuckGoResult,
    usePlaywright?: boolean,
    signal?: AbortSignal
  ): Promise<ExtractedPage | null> {
    try {
      const cacheKey = buildPageCacheKey({
        url: result.url,
        usePlaywright: usePlaywright === true,
        perPageCharLimit: this.settings.perPageCharLimit,
        compactionModel: this.settings.compactionModel,
      });
      const hit = this.pageCache.get(cacheKey);
      if (hit) {
        this.progress(`Web search: using the cached copy of ${result.url}.`);
        return {
          url: result.url,
          finalUrl: hit.page.finalUrl,
          title: result.title,
          snippet: result.snippet,
          text: hit.page.text || '(no extractable text)',
          links: hit.page.links,
          usedPlaywright: usePlaywright === true,
          cachedAgeMs: hit.ageMs,
        };
      }

      const extracted = await fetchAndExtract(result.url, this.settings, {
        usePlaywright: usePlaywright === true,
        ...(this.browserPool ? { browserPool: this.browserPool } : {}),
        ...(signal ? { signal } : {}),
      });

      // Not stored: a page cut instead of summarised (the failure may not
      // repeat) and a page with no text (a browser render that came back empty).
      if (!extracted.truncated && extracted.text) {
        this.pageCache.set(cacheKey, {
          title: extracted.title,
          text: extracted.text,
          finalUrl: extracted.finalUrl,
          links: extracted.links,
        });
      }

      return {
        url: result.url,
        finalUrl: extracted.finalUrl,
        title: result.title,
        snippet: result.snippet,
        text: extracted.text || '(no extractable text)',
        links: extracted.links,
        usedPlaywright: usePlaywright === true,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        url: result.url,
        finalUrl: result.url,
        title: result.title,
        snippet: result.snippet,
        text: `(failed to fetch page: ${reason})`,
        links: [],
        usedPlaywright: false,
      };
    }
  }
}

/**
 * Returns the web_search tool section for the system prompt.
 */
export function getToolPrompt(): string {
  const s = webSearchToolSchema;
  const p = s.parameters.properties;
  return (
    `3. ${s.name}(prompt?, queries?, max_queries?, use_playwright?)\n` +
    `   Web search (the engines the user has set up, tried in their order) with full page extraction. Returns page text, titles, snippets, and extracted links. When using results, ALWAYS cite the full URL inline immediately after the relevant sentence(s). Do NOT use generic "result_N" placeholders. Use use_playwright=true for JavaScript-heavy pages (SPAs, sites requiring client-side rendering) where standard fetching misses content.\n\n` +
    `   - prompt: ${p.prompt!.description}\n` +
    `   - queries: ${p.queries!.description}\n` +
    `   - max_queries: ${p.max_queries!.description}\n` +
    `   - use_playwright: ${p.use_playwright!.description}\n` +
    `   - CITATION: always cite the full URL inline after each referenced fact. ` +
    `     Do NOT use "result_N" placeholders. Example: "Guzman y Gomez has locations in Townsville (https://guzmanygomez.com.au/locations)"`
  );
}
