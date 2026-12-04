import { positiveInteger, type ServerRequestedWindow } from '@/app/lib/contextWindow';

/**
 * Ask the server whose context window is in force for a model on a provider: the
 * provider's own, or the global one (`GET /api/numctx`, `requestedFrom`). Used by
 * Settings and `/ctx` to decide where a number the user types is saved: a
 * provider's own window outranks the global one, so saving the global one for such
 * a provider would change nothing.
 *
 * Nothing is worked out here. `null` means the server did not answer usefully
 * (HTTP error, network failure, no model), and the caller then treats the number
 * as the global window, as it always did.
 */
export async function fetchRequestedWindow(
  model: string,
  providerId: string | null
): Promise<ServerRequestedWindow | null> {
  if (!model) {
    return null;
  }
  const params = new URLSearchParams({ model });
  if (providerId) {
    params.set('providerId', providerId);
  }
  try {
    const response = await fetch(`/api/numctx?${params.toString()}`);
    if (!response.ok) {
      return null;
    }
    const data: { requested?: unknown; requestedFrom?: unknown } | null = await response
      .json()
      .catch(() => null);
    if (!data) {
      return null;
    }
    return { requested: positiveInteger(data.requested), requestedFrom: data.requestedFrom };
  } catch {
    return null;
  }
}
