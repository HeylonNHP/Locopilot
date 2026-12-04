/**
 * Setting or clearing ONE provider's own context window.
 *
 * A provider's `numCtx` outranks the global one (`pickRequestedNumCtx`), so the
 * Settings "Context Size" field has to be able to write it, or typing a number
 * for a provider that has its own would change nothing. `PATCH
 * /api/providers/[id]` calls this; it is pure so the rule is tested without a
 * server.
 *
 * Only `numCtx` is touched: the key, address and every other provider are carried
 * over unchanged, which is why this is a patch of one entry and not a rewrite of
 * the list through `PUT /api/config` (the page never holds the other providers'
 * keys, and two tabs cannot replace each other's list).
 */

import type { ProviderConfig } from '@/types/chatConfig';

import { isFiniteInteger } from '@/services/providerValidation';

export type ProviderNumCtxResult =
  | { ok: true; providers: ProviderConfig[]; provider: ProviderConfig }
  | { ok: false; status: 400 | 404; error: string };

/**
 * `numCtx` is a positive whole number (the provider's own window) or `null`
 * (remove it, so the global window applies again). Anything else, including a
 * missing key, is refused: a patch that says nothing must not look like a save.
 */
export function setProviderNumCtx(
  providers: readonly ProviderConfig[],
  id: string,
  body: unknown
): ProviderNumCtxResult {
  if (typeof body !== 'object' || body === null || Array.isArray(body) || !('numCtx' in body)) {
    return { ok: false, status: 400, error: "The body must be an object with a 'numCtx' key." };
  }
  const numCtx = (body as { numCtx: unknown }).numCtx;
  if (numCtx !== null && (!isFiniteInteger(numCtx) || numCtx <= 0)) {
    return {
      ok: false,
      status: 400,
      error: "'numCtx' must be a positive integer, or null to use the global window.",
    };
  }
  const index = providers.findIndex((provider) => provider.id === id);
  const current = providers[index];
  if (current === undefined) {
    return { ok: false, status: 404, error: `The provider "${id}" is not configured.` };
  }
  const { numCtx: _previous, ...rest } = current;
  const provider: ProviderConfig = numCtx === null ? rest : { ...rest, numCtx };
  const next = providers.map((entry, i) => (i === index ? provider : entry));
  return { ok: true, providers: next, provider };
}
