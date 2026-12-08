import { WEB_SEARCH_MIN_REQUEST_INTERVAL_MS } from '@/constants';
import { abortableSleep } from '@/services/retryable';
import { ConcurrencyLimiter } from '@/util/concurrencyLimiter';

export interface RequestPacerOptions {
  /** The least time between the END of one request and the START of the next. */
  minIntervalMs: number;
  /** Replaceable for tests. */
  now?: () => number;
  /** Replaceable for tests; resolves `true` when `signal` aborted the wait. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
}

/**
 * Runs requests to one host ONE AT A TIME, with at least `minIntervalMs`
 * between the end of one and the start of the next, in arrival order.
 *
 * A task waiting for its turn (or for the gap) can be cancelled with an
 * `AbortSignal`; it then rejects and never runs. A failed task still counts:
 * the gap is measured from when it settled.
 */
export class RequestPacer {
  private readonly slot = new ConcurrencyLimiter(1);
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<boolean>;
  private lastSettledAt: number | undefined;

  constructor(options: RequestPacerOptions) {
    if (!Number.isFinite(options.minIntervalMs) || options.minIntervalMs < 0) {
      throw new RangeError(
        `minIntervalMs must be a non-negative number, got ${options.minIntervalMs}`
      );
    }
    this.minIntervalMs = options.minIntervalMs;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortableSleep;
  }

  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.slot.run(async () => {
      if (this.lastSettledAt !== undefined) {
        const wait = this.lastSettledAt + this.minIntervalMs - this.now();
        if (wait > 0 && (await this.sleep(wait, signal))) {
          signal?.throwIfAborted();
          throw new DOMException('Aborted', 'AbortError');
        }
      }
      signal?.throwIfAborted();
      try {
        return await task();
      } finally {
        this.lastSettledAt = this.now();
      }
    }, signal);
  }
}

/**
 * The one pacer for every DuckDuckGo request in this process: all queries of
 * all `web_search` calls, in every conversation, first pages and pagination
 * alike. DuckDuckGo answers a burst with a bot check (HTTP 202), so the
 * requests are never sent in parallel.
 */
export const duckDuckGoPacer = new RequestPacer({
  minIntervalMs: WEB_SEARCH_MIN_REQUEST_INTERVAL_MS,
});
