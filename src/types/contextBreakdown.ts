/**
 * The context-window breakdown the StatusBar popover renders.
 *
 * WHY this lives in `types/`: the shape crosses three boundaries — the chat /
 * compact routes produce it, the session row persists it, and the browser
 * renders it. Keeping it in one place means the producer and the consumer
 * cannot drift; the COMPUTATION is server-only (`src/services/contextBreakdown.ts`)
 * because the system prompt, skill bodies and tool schemas never reach the
 * client.
 *
 * The one invariant every consumer relies on: the slices ADD UP.
 *   sum(slices.tokens) === usedTokens
 *   usedTokens + bufferTokens + freeTokens === limitTokens   (when limitTokens > 0
 *     and usedTokens <= limitTokens; over the limit, buffer and free clamp to 0)
 * `other` is the residual bucket that makes the first equation true when the
 * provider's prompt count includes framing our slice estimates cannot see.
 */

/**
 * The slices of the window, in display order. `other` is the residual, not a
 * measured category.
 */
export const CONTEXT_SLICE_KEYS = [
  'messages',
  'systemPrompt',
  'skills',
  'systemTools',
  'mcpTools',
  'other',
] as const;

export type ContextSliceKey = (typeof CONTEXT_SLICE_KEYS)[number];

export interface ContextSlice {
  key: ContextSliceKey;
  tokens: number;
}

export interface ContextBreakdown {
  /** Input tokens occupying the window: the provider's prompt count, or the estimate when it reported none. */
  usedTokens: number;
  /** The window the server resolved (`effectiveNumCtx`); 0 when unknown. */
  limitTokens: number;
  /** True when `usedTokens` and the slices are local estimates, not a provider measurement. */
  estimated: boolean;
  /** Ordered by {@link CONTEXT_SLICE_KEYS}; `sum(tokens) === usedTokens`. */
  slices: ContextSlice[];
  /**
   * The compaction reply margin as drawn on the bar: the reserve clamped to
   * what is actually left of the window.
   */
  bufferTokens: number;
  /** The full reserve `computeCompactionReserveTokens(limitTokens)` asks for (unclamped). */
  reserveTokens: number;
  /** The token count at which auto-compaction fires (`computeCompactionTriggerTokens`). */
  triggerTokens: number;
  /** Unused window: `limitTokens - usedTokens - bufferTokens`, never negative. */
  freeTokens: number;
}

/**
 * The body of `GET /api/context-breakdown`: the on-demand snapshot plus the
 * (model, provider) it was measured for, so a caller can tell which selection
 * the numbers describe.
 */
export interface ContextBreakdownResponse {
  breakdown: ContextBreakdown;
  model: string;
  providerId: string;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Structural check for a snapshot that crossed a storage or network boundary
 * (the persisted `sessions.last_context_breakdown` cell and the
 * `GET /api/context-breakdown` response body). Anything that fails reads as
 * "no snapshot" — the popover shows its degraded view rather than half-parsed
 * numbers.
 *
 * It validates the SHAPE only, not the arithmetic: the reconciliation
 * invariants are the server's to keep (`buildContextBreakdown`).
 */
export function isContextBreakdown(value: unknown): value is ContextBreakdown {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<ContextBreakdown>;
  if (
    !isFiniteNumber(candidate.usedTokens) ||
    !isFiniteNumber(candidate.limitTokens) ||
    typeof candidate.estimated !== 'boolean' ||
    !isFiniteNumber(candidate.bufferTokens) ||
    !isFiniteNumber(candidate.reserveTokens) ||
    !isFiniteNumber(candidate.triggerTokens) ||
    !isFiniteNumber(candidate.freeTokens) ||
    !Array.isArray(candidate.slices)
  ) {
    return false;
  }
  for (const slice of candidate.slices as unknown[]) {
    if (typeof slice !== 'object' || slice === null) return false;
    const { key, tokens } = slice as { key?: unknown; tokens?: unknown };
    if (
      typeof key !== 'string' ||
      !(CONTEXT_SLICE_KEYS as readonly string[]).includes(key) ||
      !isFiniteNumber(tokens)
    ) {
      return false;
    }
  }
  return true;
}
