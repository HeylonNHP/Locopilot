import type { ToolSchema } from '@/tools/tools';

export const fetchUrlToolSchema: ToolSchema = {
  name: 'fetch_url',
  description:
    'Fetches content from a specific URL and returns extracted page text. Use this for known URLs, not for searching. Useful for retrieving article content, documentation, or specific web pages. By default you receive the WHOLE page, not a summary. If the whole page would not fit in the room left in your context window, the page is NOT returned: you get a notice with its size and the room left, and you choose by what you do next: call again with accept_large_page=true to receive the whole page anyway (your history may then be compacted), call again with full_content=false to receive a summary written by a model (or, if that fails, the page cut to its first characters; a note under the page says which), or skip the page by not calling again. The page is always read live, never from the web_search cache.',
  parameters: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'A full http or https URL to fetch, for example: https://example.com/article',
      },
      use_playwright: {
        type: 'boolean',
        description:
          'When true, uses a real browser (Playwright) to render the page before extracting text. Useful for JavaScript-heavy pages. May be slower but provides more complete content extraction.',
      },
      full_content: {
        type: 'boolean',
        description:
          'Defaults to true: the whole extracted page is returned. Set false to receive a summary instead (or, if the summary fails, the page cut to the per-page character limit set by the user). Use false for a page you only need the gist of, or after a large-page notice when you want less than the whole page.',
      },
      accept_large_page: {
        type: 'boolean',
        description:
          'Set true only after a large-page notice told you the whole page does not fit in your remaining context window, and you still want all of it. Without it, a page that does not fit is withheld and the notice is returned instead.',
      },
    },
    required: ['url'],
  },
};

import type { ContextUsage } from '@/tools/toolRegistry';

import { READ_FILE_TOKEN_CRITICAL_PCT, READ_FILE_TOKEN_WARN_PCT } from '@/constants';
import { computeCompactionTriggerTokens } from '@/services/compact/budget';
import { countCalibratedTextTokens } from '@/services/tokenizer';
import { fetchAndExtract } from '@/tools/web/htmlExtractor';

import type { WebSearchSettings } from './webSearchTool';

export interface FetchUrlToolArgs {
  url?: string;
  use_playwright?: boolean;
  /** Defaults to true (the whole page). `false` asks for a summary. */
  full_content?: boolean;
  /** Receive a whole page even when it does not fit in the room left. */
  accept_large_page?: boolean;
}

export interface FetchUrlOptions {
  settings: WebSearchSettings;
  /** Model name for the current request (used for token-estimating context-window warnings). */
  model?: string | undefined;
  /** Context window size for the current request (used for token-estimating context-window warnings). */
  numCtx?: number | undefined;
  /**
   * How full the caller's window is at the moment the tool runs. Without it,
   * `numCtx` alone is used and the history is assumed empty.
   */
  contextUsage?: (() => ContextUsage | undefined) | undefined;
  onProgress?: (message: string) => void;
  /** Called when the page could not be fetched. */
  onFailure?: () => void;
}

type UsageReading =
  | { kind: 'measured'; usage: ContextUsage }
  | { kind: 'unknown' }
  | { kind: 'none' };

const UNKNOWN_WINDOW_NOTE =
  '\n[Note: the context window is unknown, so this page was not checked against the room left.]';

/** The links as the result prints them. */
export function renderLinks(links: readonly { text: string; url: string }[]): string {
  return links.length > 0 ? links.map((l) => `- [${l.text}](${l.url})`).join('\n') : '(none)';
}

/** What replaces the links block when it would not fit (never a silent cut). */
function linksOmittedLine(count: number, tokens: number): string {
  return `omitted — ${count.toLocaleString('en-AU')} links, about ${tokens.toLocaleString('en-AU')} tokens, would not fit in your remaining context window. Call again with accept_large_page=true to receive them.`;
}

function safeTokenCount(text: string, model: string): number {
  try {
    return countCalibratedTextTokens(text, model);
  } catch {
    return 0;
  }
}

/** The exact string a page result is returned as. */
function assemblePageResult(parts: {
  warning: string;
  finalUrl: string;
  title: string;
  text: string;
  methodNote: string;
  linksBlock: string;
}): string {
  return [
    parts.warning,
    'fetch_url_result:',
    `url: ${parts.finalUrl}`,
    `title: ${parts.title || '(untitled)'}`,
    `text:\n${parts.text || '(no extractable text)'}${parts.methodNote}`,
    `links:\n${parts.linksBlock}`,
    `\nSOURCES (use these exact numbers and real URLs when citing; do not invent URLs):\n[1] ${
      parts.title || '(untitled)'
    } — ${parts.finalUrl}`,
  ]
    .filter((part) => part.length > 0)
    .join('\n');
}

export class FetchUrlTool {
  private readonly settings: WebSearchSettings;
  private readonly model: string | undefined;
  private readonly numCtx: number | undefined;
  private readonly contextUsage: (() => ContextUsage | undefined) | undefined;
  private readonly onProgress: ((message: string) => void) | undefined;
  private readonly onFailure: (() => void) | undefined;

  constructor(options: FetchUrlOptions) {
    this.settings = options.settings;
    this.model = options.model;
    this.numCtx = options.numCtx;
    this.contextUsage = options.contextUsage;
    this.onProgress = options.onProgress;
    this.onFailure = options.onFailure;
  }

  async run(args: FetchUrlToolArgs, signal?: AbortSignal): Promise<string> {
    const rawUrl = (args.url ?? '').trim();
    if (!rawUrl) {
      return '[fetch_url error: missing required argument "url".]';
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      return '[fetch_url error: invalid URL.]';
    }

    if (!/^https?:$/i.test(parsedUrl.protocol)) {
      return '[fetch_url error: only http and https URLs are supported.]';
    }

    const url = parsedUrl.toString();
    this.progress(`Fetch URL: loading ${url}...`);

    // The whole page is the default; only an explicit `false` asks for a summary.
    const wholePage = args.full_content !== false;

    try {
      const result = await fetchAndExtract(url, this.settings, {
        usePlaywright: args.use_playwright === true,
        fullContent: wholePage,
        ...(signal ? { signal } : {}),
      });

      this.progress('Fetch URL: completed.');

      // What the owner of the window says about it. `unknown` (a reporter that
      // has no window) is NOT replaced by the parent's `numCtx`: that window
      // belongs to someone else.
      const reading = this.currentUsage();
      const usage = reading.kind === 'measured' ? reading.usage : undefined;
      const model = this.model;
      const check = wholePage && args.accept_large_page !== true;

      const methodNote =
        (args.use_playwright
          ? '\n[Note: This page was rendered using Playwright (browser) because use_playwright was requested.]'
          : '') + (check && reading.kind === 'unknown' ? UNKNOWN_WINDOW_NOTE : '');

      const linksBlock = renderLinks(result.links);
      const parts = {
        finalUrl: result.finalUrl,
        title: result.title,
        text: result.text,
        methodNote,
      };
      // The returned string, built FIRST, is what gets measured: the text
      // alone would leave the links block (hundreds of lines on a link-heavy
      // page) and the framing unmeasured. The token warning's own few tokens
      // are not counted: it is only added after the measurement, and its size
      // depends on it.
      let chosenLinks = linksBlock;
      let body = assemblePageResult({ ...parts, warning: '', linksBlock: chosenLinks });

      // A whole page that will not fit is withheld, and the MODEL decides
      // what to do (whole / summary / skip) from the notice it reads. The page
      // was downloaded to measure it, so a follow-up call downloads it again.
      if (check && usage && model) {
        const decision = assessWholePage(body, model, usage);
        if (decision.tooLarge) {
          // The text may fit without the links: return it, and SAY the links
          // were left out (never silently).
          if (result.links.length > 0) {
            const omitted = linksOmittedLine(
              result.links.length,
              safeTokenCount(linksBlock, model)
            );
            const withoutLinks = assemblePageResult({ ...parts, warning: '', linksBlock: omitted });
            if (!assessWholePage(withoutLinks, model, usage).tooLarge) {
              chosenLinks = omitted;
              body = withoutLinks;
            }
          }
          if (chosenLinks === linksBlock) {
            this.progress('Fetch URL: page does not fit in the remaining context window.');
            return buildLargePageNotice(
              result.finalUrl,
              result.title,
              decision.pageTokens,
              usage,
              decision.roomTokens
            );
          }
        }
      }

      // ── Token-aware context window warning ─────────────────
      // When compaction is skipped (full_content=true) or when a
      // page is still large after compaction, warn the LLM so it
      // can decide whether to sub-agent the analysis rather than
      // blowing out the context window.
      const warning = buildContextWindowWarning(body, this.model, usage?.windowTokens, wholePage);
      return assemblePageResult({ ...parts, warning, linksBlock: chosenLinks });
    } catch (err) {
      this.onFailure?.();
      const reason = err instanceof Error ? err.message : String(err);
      return ['fetch_url_result:', `url: ${url}`, `error: failed to fetch page: ${reason}`].join(
        '\n'
      );
    }
  }

  /**
   * Three answers, so "the owner cannot say" is never confused with "no owner":
   * - a reporter is present: its window when it has one (`measured`), else
   *   `unknown`. The parent's `numCtx` is never substituted: a sub-agent's
   *   reporter with no window must not be judged by the parent's.
   * - no reporter: `numCtx` with an empty history (`measured`), or `none`.
   */
  private currentUsage(): UsageReading {
    if (this.contextUsage) {
      const reported = this.contextUsage();
      return reported && reported.windowTokens > 0
        ? { kind: 'measured', usage: reported }
        : { kind: 'unknown' };
    }
    if (this.numCtx && this.numCtx > 0) {
      return { kind: 'measured', usage: { windowTokens: this.numCtx, usedTokens: 0 } };
    }
    return { kind: 'none' };
  }

  private progress(message: string): void {
    if (this.onProgress) this.onProgress(message);
  }
}

export function getToolPrompt(): string {
  const s = fetchUrlToolSchema;
  const p = s.parameters.properties;
  return (
    `4. ${s.name}(url, use_playwright?, full_content?, accept_large_page?)\n` +
    `   ${s.description}\n\n` +
    `   - url: ${p.url!.description}\n` +
    `   - use_playwright: ${p.use_playwright!.description}\n` +
    `   - full_content: ${p.full_content!.description}\n` +
    `   - accept_large_page: ${p.accept_large_page!.description}\n`
  );
}

/**
 * Estimates the token cost of a piece of extracted page text and returns a
 * human-readable warning suitable for prepending to the tool result when
 * the content would consume a significant fraction of the model's context
 * window. The thresholds mirror those used by read_file and read_pdf so the
 * LLM gets a consistent signal across large-content tools.
 *
 * @param text - What is returned (text, links and framing, without the warning itself).
 * @param model - Model name, used to look up a tokenizer. If undefined, no warning is produced.
 * @param numCtx - The window of the owner of the conversation. If undefined or unknown, no warning is produced.
 * @param fullContent - When true, the warning explicitly notes that compaction was skipped,
 *                      which is the most common reason a fetch_url result is unexpectedly large.
 */
export function buildContextWindowWarning(
  text: string,
  model: string | undefined,
  numCtx: number | undefined,
  fullContent: boolean
): string {
  if (!text || text.length === 0) return '';
  if (!model || !numCtx || numCtx <= 0) return '';

  let tokenEstimate = 0;
  try {
    tokenEstimate = countCalibratedTextTokens(text, model);
  } catch {
    return '';
  }
  if (tokenEstimate <= 0) return '';

  const pct = (tokenEstimate / numCtx) * 100;
  const skippedCompaction = fullContent ? ' (this is the whole page, not a summary)' : '';

  if (pct >= READ_FILE_TOKEN_CRITICAL_PCT) {
    return (
      `\n🚨  Token Warning: This page content is approximately ${tokenEstimate.toLocaleString()} tokens (~${pct.toFixed(2)}% of your ${numCtx.toLocaleString()}-token context window)${skippedCompaction}.\n` +
      `⚠️  Loading this entire page into context is strongly discouraged. Use sub-agents to analyze it instead.\n` +
      `💡  Sub-agents have isolated context and won't consume your working memory — send them the URL and ask them to answer your question.\n`
    );
  }
  if (pct >= READ_FILE_TOKEN_WARN_PCT) {
    return (
      `\n⚠️  Token Notice: This page content is approximately ${tokenEstimate.toLocaleString()} tokens (~${pct.toFixed(2)}% of your ${numCtx.toLocaleString()}-token context window)${skippedCompaction}.\n` +
      `💡  Consider using sub-agents to process large pages — they have isolated context and won't consume your working memory.\n`
    );
  }
  return '';
}

/** What `assessWholePage` found. */
export interface WholePageAssessment {
  /** The page's size in provider tokens (calibrated). */
  pageTokens: number;
  /** Tokens the window can take before auto-compaction would start. */
  roomTokens: number;
  /** True when the whole page does not fit in `roomTokens`. */
  tooLarge: boolean;
}

/**
 * Decides whether a whole page fits in the room the conversation has left.
 *
 * "Room" is what is left BEFORE auto-compaction would start (the window minus
 * what is used, stopped at the compaction trigger), not before the window is
 * literally full: a page that fits only by crossing the trigger would
 * summarise the user's history away on the next step, and a reply needs
 * space too. The page is measured with the CALIBRATED counter because the
 * window is denominated in provider tokens.
 *
 * Pass the string that will be RETURNED (text, links and framing), not the
 * page text alone: the links of a link-heavy page cost as much as its text.
 * The token warning's own few tokens are not part of it.
 *
 * Never throws: a text the tokenizer cannot measure is treated as fitting,
 * because refusing a page on a measurement failure would be worse than a
 * large page.
 */
export function assessWholePage(
  text: string,
  model: string,
  usage: ContextUsage
): WholePageAssessment {
  const roomTokens = Math.max(
    0,
    computeCompactionTriggerTokens(usage.windowTokens) - Math.max(0, usage.usedTokens)
  );
  let pageTokens = 0;
  try {
    pageTokens = countCalibratedTextTokens(text, model);
  } catch {
    return { pageTokens: 0, roomTokens, tooLarge: false };
  }
  return { pageTokens, roomTokens, tooLarge: pageTokens > roomTokens };
}

/**
 * The tool result returned INSTEAD of a page that does not fit. It carries no
 * page text and no links: the model reads it and chooses one of three actions.
 */
export function buildLargePageNotice(
  url: string,
  title: string,
  pageTokens: number,
  usage: ContextUsage,
  roomTokens: number
): string {
  const remaining = Math.max(0, usage.windowTokens - usage.usedTokens);
  const n = (value: number): string => value.toLocaleString('en-AU');
  return [
    'fetch_url_result:',
    `url: ${url}`,
    `title: ${title || '(untitled)'}`,
    `page_not_returned: the whole page is about ${n(pageTokens)} tokens and does not fit in your remaining context window.`,
    `context: window ${n(usage.windowTokens)} tokens, used ${n(usage.usedTokens)}, remaining ${n(remaining)}; about ${n(roomTokens)} tokens fit before your history would be auto-compacted. (Token counts are estimates.)`,
    'Choose one:',
    `1. Receive the whole page: call fetch_url again with url "${url}", accept_large_page=true. Your earlier history will probably be compacted to make room.`,
    `2. Receive a summary: call fetch_url again with url "${url}", full_content=false.`,
    '3. Skip the page: do not call fetch_url again for it, and carry on without it.',
    "The page is downloaded again on the next call. Calls from a sub-agent use that sub-agent's own window.",
  ].join('\n');
}
