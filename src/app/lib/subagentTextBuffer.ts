/**
 * Coalesces a sub-agent's streamed text before it reaches the store.
 *
 * A sub-agent streams its reply in many small pieces (`subagent_chunk`), and
 * every dispatch re-renders the page, so the pieces of one agent are joined
 * and dispatched together once per window. Moved out of `useChatStream` so the
 * timing and ordering rules can be tested with a fake clock
 * (tests/subagent-text-buffer.test.mjs).
 *
 * Three rules:
 *
 * 1. A FIXED window from the first buffered piece, not a debounce. The old
 *    timer was restarted by every piece, so an agent that streamed faster than
 *    one piece per window showed nothing until it paused.
 * 2. Keyed by session, tool call AND agent. Agent ids are names the model
 *    picks ("researcher"), so two conversations, or two calls of one
 *    conversation, can use the same one, and text must never be flushed into
 *    another call's trace.
 * 3. Order is the caller's to keep: anything else dispatched for the same
 *    agent (a line, a clear) must call `flushAgent` or `discardAgent` FIRST,
 *    or the line overtakes the text the server sent before it.
 */

/** One agent's text that has not been dispatched yet. */
export interface PendingSubagentText {
  toolCallId: string;
  agentId: string;
  /** The session the text belongs to; `undefined` before the server says. */
  sessionId: number | undefined;
  text: string;
}

export interface SubagentTextBuffer {
  /** Add a piece; it is dispatched within one window of the first piece. */
  append(sessionId: number | undefined, toolCallId: string, agentId: string, text: string): void;
  /** Dispatch this agent's buffered text now, if there is any. */
  flushAgent(sessionId: number | undefined, toolCallId: string, agentId: string): void;
  /** Drop this agent's buffered text without dispatching it. */
  discardAgent(sessionId: number | undefined, toolCallId: string, agentId: string): void;
  /**
   * Dispatch every entry of `sessionId`, and every entry that has no session
   * yet, now (the end of a turn).
   */
  flushSession(sessionId: number | undefined): void;
  /**
   * Point the entries of a turn whose session did not exist yet (`fromKey`,
   * or no session at all) at the session the server just created.
   */
  adoptSession(fromKey: number, toSessionId: number): void;
  /** How many agents have text waiting. */
  size(): number;
}

export interface SubagentTextBufferOptions {
  /** How long the first buffered piece may wait before it is dispatched. */
  windowMs: number;
  schedule?: (callback: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

interface Entry extends PendingSubagentText {
  handle: unknown;
}

function keyOf(sessionId: number | undefined, toolCallId: string, agentId: string): string {
  return `${sessionId ?? ''}\u0000${toolCallId}\u0000${agentId}`;
}

export function createSubagentTextBuffer(
  onFlush: (pending: PendingSubagentText) => void,
  options: SubagentTextBufferOptions
): SubagentTextBuffer {
  const {
    windowMs,
    schedule = (callback, ms) => setTimeout(callback, ms),
    cancel = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  } = options;

  const entries = new Map<string, Entry>();

  function remove(entry: Entry): void {
    cancel(entry.handle);
    entries.delete(keyOf(entry.sessionId, entry.toolCallId, entry.agentId));
  }

  function flush(entry: Entry): void {
    remove(entry);
    onFlush({
      toolCallId: entry.toolCallId,
      agentId: entry.agentId,
      sessionId: entry.sessionId,
      text: entry.text,
    });
  }

  return {
    append(sessionId, toolCallId, agentId, text) {
      if (!text) return;
      const existing = entries.get(keyOf(sessionId, toolCallId, agentId));
      if (existing) {
        // Rule 1: the window is NOT restarted.
        existing.text += text;
        return;
      }
      const entry: Entry = { toolCallId, agentId, sessionId, text, handle: undefined };
      entries.set(keyOf(sessionId, toolCallId, agentId), entry);
      // The timer flushes the entry object, not a key captured now, so an
      // entry re-pointed by `adoptSession` flushes into its real session.
      entry.handle = schedule(() => {
        if (entries.get(keyOf(entry.sessionId, entry.toolCallId, entry.agentId)) === entry) {
          flush(entry);
        }
      }, windowMs);
    },

    flushAgent(sessionId, toolCallId, agentId) {
      const entry = entries.get(keyOf(sessionId, toolCallId, agentId));
      if (entry) flush(entry);
    },

    discardAgent(sessionId, toolCallId, agentId) {
      const entry = entries.get(keyOf(sessionId, toolCallId, agentId));
      if (entry) remove(entry);
    },

    flushSession(sessionId) {
      for (const entry of entries.values()) {
        if (entry.sessionId === sessionId || entry.sessionId === undefined) {
          flush(entry);
        }
      }
    },

    adoptSession(fromKey, toSessionId) {
      for (const entry of entries.values()) {
        if (entry.sessionId === fromKey || entry.sessionId === undefined) {
          entries.delete(keyOf(entry.sessionId, entry.toolCallId, entry.agentId));
          entry.sessionId = toSessionId;
          const key = keyOf(toSessionId, entry.toolCallId, entry.agentId);
          const clash = entries.get(key);
          if (clash) {
            // Text for the real session arrived before `session_created`
            // re-pointed this one. The re-pointed text came FIRST.
            remove(clash);
            entry.text += clash.text;
          }
          entries.set(key, entry);
        }
      }
    },

    size() {
      return entries.size;
    },
  };
}
