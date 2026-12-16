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
 *   usedTokens + bufferTokens + freeTokens === limitTokens   (when limitTokens > 0)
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
