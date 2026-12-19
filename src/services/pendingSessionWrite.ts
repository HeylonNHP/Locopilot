import type { ChatMessage } from '@/services/adapters/llmAdapter';

/** One database write: what to save, and how to mark it saved. */
export interface SessionWriteBatch {
  /** True when the batch rewrites the history instead of adding to it. */
  readonly replacing: boolean;
  /** The replacement history, without what was queued after it; null when adding. */
  readonly replacement: readonly ChatMessage[] | null;
  /** Messages queued and not yet saved (after the replacement, if any). */
  readonly appends: readonly ChatMessage[];
  /** The conversation to save, given what the database holds now. */
  build(fresh: ChatMessage[]): ChatMessage[];
  /** Call only after the write succeeded; a failed batch stays queued. */
  commit(): void;
}

/** How to save a batch, from the cheapest write to the dearest. */
export type SessionWritePlan =
  /** Add rows; nothing stored is read or rewritten. */
  | { kind: 'append'; messages: readonly ChatMessage[] }
  /** Rewrite the history; the stored one is not needed. */
  | { kind: 'replace'; messages: readonly ChatMessage[] }
  /** Rewrite from the stored history. */
  | { kind: 'rebuild'; build: (fresh: ChatMessage[]) => ChatMessage[] };

/**
 * A batch is appended unless it replaces the history, or prune marks have to
 * be copied onto stored rows (`syncMarks`). A replacement already carries the
 * marks.
 */
export function planSessionWrite(
  batch: SessionWriteBatch,
  { marksDirty, syncMarks }: MarkSync
): SessionWritePlan {
  if (batch.replacement !== null) {
    return { kind: 'replace', messages: [...batch.replacement, ...batch.appends] };
  }
  if (marksDirty) return { kind: 'rebuild', build: (fresh) => syncMarks(batch.build(fresh)) };
  return { kind: 'append', messages: batch.appends };
}

export interface MarkSync {
  marksDirty: boolean;
  syncMarks: (next: ChatMessage[]) => ChatMessage[];
}

/** The messages of a turn that are not saved yet. */
export class PendingSessionWrite {
  private replacement: ChatMessage[] | null = null;
  private appends: ChatMessage[] = [];

  append(...messages: ChatMessage[]): void {
    this.appends.push(...messages);
  }

  /**
   * Replace the saved history (a compaction). `history` is the whole
   * conversation, so it already holds everything queued: appending that again
   * would save it twice.
   */
  replaceWith(history: readonly ChatMessage[]): void {
    this.replacement = [...history];
    this.appends = [];
  }

  get isEmpty(): boolean {
    return this.replacement === null && this.appends.length === 0;
  }

  take(): SessionWriteBatch {
    const replacement = this.replacement;
    const appends = [...this.appends];
    return {
      replacing: replacement !== null,
      replacement,
      appends,
      build: (fresh) => [...(replacement ?? fresh), ...appends],
      commit: () => {
        if (this.replacement === replacement) this.replacement = null;
        const written = new Set(appends);
        this.appends = this.appends.filter((message) => !written.has(message));
      },
    };
  }
}
