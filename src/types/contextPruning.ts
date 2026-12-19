/**
 * Types for context pruning: the model (or the automatic safety net) removing
 * old content from what it is sent, without changing what is saved or shown.
 * Import-free, so any bundle can use it.
 */

/** A part of a message that can be left out of requests. Never a user message. */
export type PrunablePart = 'result' | 'arguments' | 'text' | 'thinking';

export type PruneSource = 'model' | 'auto';

/**
 * Saved on a message (`ChatMessage.pruned`): which parts requests leave out.
 * The original fields are never touched, so the page still shows them and a
 * `restore` is only deleting the mark.
 */
export interface PruneMark {
  parts: Partial<Record<PrunablePart, PruneSource>>;
}

export type ContextEventName =
  | 'list'
  | 'prune'
  | 'restore'
  | 'refused'
  | 'auto_stub'
  | 'auto_stub_skipped'
  /** The model made again a call whose result had been removed. */
  | 'refetch'
  | 'compaction'
  /** One per chat turn that ran tools: the denominator for usage rates. */
  | 'turn_end';

/** One row of `context_events`. Numbers and names only: never message text. */
export interface ContextEvent {
  event: ContextEventName;
  sessionId?: number | undefined;
  requestId?: string | undefined;
  /** Set for a sub-agent's own history. */
  agentId?: string | undefined;
  source?: PruneSource | undefined;
  model?: string | undefined;
  provider?: string | undefined;
  windowTokens?: number | undefined;
  tokensBefore?: number | undefined;
  tokensAfter?: number | undefined;
  itemCount?: number | undefined;
  detail?: Record<string, number | string | boolean> | undefined;
}
