/**
 * The budget note: a one-line statement of how much room a model has left,
 * attached to the last tool result of every tool-call turn.
 *
 * WHY. A model with a 500k window has no sense of how much of it a long run
 * has used, or how many times its history has been compacted. The note states
 * those facts and nothing else: it is not an instruction, and it never asks
 * the model to be brief. It also states how much `manage_context` could free
 * (the owner's choice, as the prompt for the model to use that tool).
 * The one suggestion it makes, also the owner's choice, is to consider
 * `run_subagents` for work that could fill the remaining room. It is advice-free information; the hard ceilings live
 * elsewhere.
 *
 * HOW IT TRAVELS. The note is a LLM-only field (`ChatMessage.budgetNote`) on
 * the tool message. `toWireMessages` (src/services/wireMessages.ts) folds it
 * into the tool result's text at the moment a request is built, so:
 *  - it is never shown in the page and never written to SQLite (the history
 *    writer saves named columns only);
 *  - compaction never summarises it (the serialiser reads `content` only);
 *  - an older note is NOT rewritten as the run goes on, because rewriting
 *    earlier messages would break the provider's prompt cache. Each note is
 *    a true statement about the moment it was written.
 * After a compaction every surviving message loses its note
 * ({@link stripBudgetNotes}): the numbers would be stale and the history was
 * rewritten anyway.
 *
 * The module has no imports from the server, so it is safe in any bundle.
 */

import type { ChatMessage } from './adapters/llmAdapter';

/** "Low room" is stated as a fact when this share of the room, or less, is left. */
export const BUDGET_NOTE_LOW_ROOM_RATIO = 0.1;

/** What a note reports. All counts are for the run it is written in. */
export interface BudgetNoteInput {
  /** Compaction trigger in tokens (`computeCompactionTriggerTokens(numCtx)`). */
  triggerTokens: number;
  /** Estimated tokens the next request will carry (history, tool schemas). */
  usedTokens: number;
  /** Compactions so far in this run (a sub-agent's life, or this turn). */
  compactions: number;
  /** Tool calls made so far in this run, including the ones just answered. */
  toolCalls: number;
  /** Milliseconds since the run started. */
  elapsedMs: number;
  /** Tokens `manage_context` could free, when the model has that tool. */
  reclaimableTokens?: number;
  /** True when the model has `run_subagents` (never a sub-agent). */
  canDelegate?: boolean;
}

/** The delegation hint appears from this share of the trigger. */
export const BUDGET_NOTE_DELEGATE_FROM_RATIO = 0.4;
export const BUDGET_NOTE_DELEGATE_HINT =
  'if the work ahead could push you into compaction, consider giving it to run_subagents, which uses their context instead of yours';

/** The reclaimable figure appears from this share of the trigger ... */
export const BUDGET_NOTE_RECLAIM_FROM_RATIO = 0.4;
/** ... and only when there is at least this much to free. */
export const BUDGET_NOTE_MIN_RECLAIM_TOKENS = 2000;

/** `212,000` tokens as `~212k`; small values to the nearest hundred. */
export function formatApproxTokens(tokens: number): string {
  const value = Math.max(0, Math.round(tokens));
  if (value >= 10_000) {
    return `~${Math.round(value / 1000).toLocaleString('en-AU')}k`;
  }
  return `~${(Math.round(value / 100) * 100).toLocaleString('en-AU')}`;
}

/** `95 s` -> `1 min`, `38.4 min` -> `38 min`, `3,900 s` -> `1 h 5 min`. */
export function formatElapsed(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) {
    return '<1 min';
  }
  if (minutes < 60) {
    return `${minutes} min`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/**
 * The note's text, or `null` when there is nothing true to say (no trigger:
 * the window is unknown, so "tokens until compaction" would be invented).
 */
export function formatBudgetNote(input: BudgetNoteInput): string | null {
  const { triggerTokens, usedTokens, compactions, toolCalls, elapsedMs } = input;
  if (!Number.isFinite(triggerTokens) || triggerTokens <= 0 || !Number.isFinite(usedTokens)) {
    return null;
  }
  const remaining = Math.max(0, triggerTokens - usedTokens);
  const parts = [
    remaining === 0
      ? 'context compaction is due before the next request'
      : `${formatApproxTokens(remaining)} tokens until context compaction`,
    `compactions so far: ${Math.max(0, compactions)}`,
    `tool calls: ${Math.max(0, toolCalls)}`,
    `elapsed: ${formatElapsed(elapsedMs)}`,
  ];
  const { reclaimableTokens = 0, canDelegate = false } = input;
  if (
    reclaimableTokens >= BUDGET_NOTE_MIN_RECLAIM_TOKENS &&
    usedTokens >= triggerTokens * BUDGET_NOTE_RECLAIM_FROM_RATIO
  ) {
    parts.push(`removable with manage_context: ${formatApproxTokens(reclaimableTokens)}`);
  }
  // Not once compaction is due: it happens before anything could be delegated.
  if (
    canDelegate &&
    remaining > 0 &&
    usedTokens >= triggerTokens * BUDGET_NOTE_DELEGATE_FROM_RATIO
  ) {
    parts.push(BUDGET_NOTE_DELEGATE_HINT);
  }
  let note = `[Budget: ${parts.join(' · ')}`;
  if (remaining > 0 && remaining / triggerTokens <= BUDGET_NOTE_LOW_ROOM_RATIO) {
    note += ` · under ${Math.round(BUDGET_NOTE_LOW_ROOM_RATIO * 100)}% of the room before compaction remains`;
  }
  return `${note}]`;
}

/**
 * Put `note` on the LAST tool message of a tool-call block (one note per
 * block, not one per result). Returns the same array. A block with no tool
 * message, or a null note, is left alone.
 */
export function attachBudgetNote(toolResults: ChatMessage[], note: string | null): ChatMessage[] {
  if (!note) {
    return toolResults;
  }
  for (let index = toolResults.length - 1; index >= 0; index -= 1) {
    const result = toolResults[index];
    if (result?.role === 'tool') {
      toolResults[index] = { ...result, budgetNote: note };
      break;
    }
  }
  return toolResults;
}

/** The messages without any budget note; the same array when none carries one. */
export function stripBudgetNotes(messages: ChatMessage[]): ChatMessage[] {
  if (!messages.some((message) => message.budgetNote !== undefined)) {
    return messages;
  }
  return messages.map((message) => {
    if (message.budgetNote === undefined) {
      return message;
    }
    const { budgetNote: _dropped, ...rest } = message;
    return rest;
  });
}

/** The tool result's text as a model should read it: the result, then the note. */
export function withBudgetNoteText(content: string, note: string): string {
  return `${content}\n\n${note}`;
}
