import type { ChatMessage } from '@/services/adapters/llmAdapter';

/** One database write: what to save, and how to mark it saved. */
export interface SessionWriteBatch {
  /** True when the batch rewrites the history instead of adding to it. */
  readonly replacing: boolean;
  /** The conversation to save, given what the database holds now. */
  build(fresh: ChatMessage[]): ChatMessage[];
  /** Call only after the write succeeded; a failed batch stays queued. */
  commit(): void;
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
      build: (fresh) => [...(replacement ?? fresh), ...appends],
      commit: () => {
        if (this.replacement === replacement) this.replacement = null;
        const written = new Set(appends);
        this.appends = this.appends.filter((message) => !written.has(message));
      },
    };
  }
}
