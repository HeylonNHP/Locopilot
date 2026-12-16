/**
 * Client side of `GET /api/context-breakdown` — the on-demand breakdown the
 * context-usage popover fetches when it opens (and on Refresh).
 *
 * The URL builder and the body parser are pure so they are pinned by tests
 * without a network; `fetchContextBreakdown` accepts an injected `fetch` for
 * the same reason. Every failure reads as `null`: the popover keeps whatever
 * snapshot it already had and shows its degraded view when there is none.
 */

import { type ContextBreakdown, isContextBreakdown } from '@/types/contextBreakdown';

export interface ContextBreakdownRequest {
  /** The conversation whose stored messages to measure; null/absent = none yet. */
  sessionId?: number | null;
  /** The conversation's model; absent = the server's saved selection. */
  model?: string | null;
  /** The conversation's provider id; absent = the server's saved selection. */
  providerId?: string | null;
}

/** `/api/context-breakdown` with only the parameters that are actually set. */
export function contextBreakdownRequestUrl(params: ContextBreakdownRequest): string {
  const search = new URLSearchParams();
  const sessionId = params.sessionId;
  if (typeof sessionId === 'number' && Number.isSafeInteger(sessionId) && sessionId > 0) {
    search.set('sessionId', String(sessionId));
  }
  const model = params.model?.trim();
  if (model) search.set('model', model);
  const providerId = params.providerId?.trim();
  if (providerId) search.set('providerId', providerId);
  const query = search.toString();
  return `/api/context-breakdown${query ? `?${query}` : ''}`;
}

/** The snapshot out of a response body, or `null` for anything malformed. */
export function parseContextBreakdownBody(body: unknown): ContextBreakdown | null {
  if (typeof body !== 'object' || body === null) return null;
  const breakdown = (body as { breakdown?: unknown }).breakdown;
  return isContextBreakdown(breakdown) ? breakdown : null;
}

export interface FetchContextBreakdownOptions {
  signal?: AbortSignal;
  /** Injected for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

/**
 * Ask the server to measure the current state. Resolves to the snapshot, or
 * `null` on any failure (non-OK status, network error, malformed body, abort) —
 * callers treat "no answer" as "keep what you had".
 */
export async function fetchContextBreakdown(
  params: ContextBreakdownRequest,
  options: FetchContextBreakdownOptions = {}
): Promise<ContextBreakdown | null> {
  const doFetch = options.fetchImpl ?? fetch;
  try {
    const response = await doFetch(contextBreakdownRequestUrl(params), {
      method: 'GET',
      cache: 'no-store',
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) return null;
    const body: unknown = await response.json().catch(() => null);
    return parseContextBreakdownBody(body);
  } catch {
    return null;
  }
}
