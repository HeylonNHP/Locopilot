/**
 * Raised when a search backend refuses a search because it took the client for
 * a bot (DuckDuckGo's CAPTCHA page, HTTP 202). It is an ERROR, not an empty
 * result list: an empty list reads as "the search found nothing", and a model
 * that is told that concludes the search tool is broken and gives up on it.
 *
 * The message is what the model reads (`search_error: <message>`), so it says
 * what happened and what to do next, in plain words.
 */
export class SearchBlockedError extends Error {
  /** Which backend refused (for logs and for a future backend switch). */
  readonly backend: string;

  constructor(backend: string, detail?: string) {
    const suffix = detail ? ` (${detail})` : '';
    super(
      `${backend} blocked this search with a bot check, so no results came back. ` +
        `This is a block, not an empty result: the query may be fine. ` +
        `Do not repeat the same search straight away; retry later, or use fetch_url ` +
        `on a page you already know.${suffix}`
    );
    this.name = 'SearchBlockedError';
    this.backend = backend;
  }
}

/** True for a `SearchBlockedError`, also across module realms (duck-typed on `name`). */
export function isSearchBlockedError(err: unknown): err is SearchBlockedError {
  return err instanceof Error && err.name === 'SearchBlockedError';
}
