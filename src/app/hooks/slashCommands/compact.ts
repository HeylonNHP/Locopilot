import { type EventSourceMessage, EventSourceParserStream } from 'eventsource-parser/stream';

import type { ChatMessage } from '@/app/lib/chatStore';

import { positiveInteger } from '@/app/lib/contextWindow';
import { NEW_SESSION_KEY, streamKeyFor } from '@/app/lib/streamKey';
import { COMPACT_FOCUS_MAX_CHARS, normaliseCompactionFocus } from '@/services/compact/focus';
import { formatCompactionReceipt } from '@/services/compact/receipt';
import { describeError, isAbortError } from '@/util/error';

import type { SlashCommandContext, SlashCommandHandler } from './types';

import {
  hasSelectedModel,
  isVisibleSessionCompacting,
  postJson,
  requireLoadedTranscript,
} from './shared';

type CompactionErrorKind = 'client_abort' | 'llm_error' | undefined;

/**
 * Carries the server's own classification of a failed compaction run so the
 * UI can distinguish a client disconnect from a real pipeline failure.
 */
class CompactionError extends Error {
  readonly kind: CompactionErrorKind;

  constructor(message: string, kind: CompactionErrorKind) {
    super(message);
    this.name = 'CompactionError';
    this.kind = kind;
  }
}

/**
 * A stream that dies mid-read (browser disconnect, proxy idle timeout, tab
 * reload) surfaces as a Gecko/undici transport error rather than a clean
 * AbortError. Treat those the same as an intentional abort: the `/compact`
 * stream is one-way, so the client cannot know whether the server finished
 * the work after the disconnect — and in practice it often has, since the
 * route persists before emitting its final event.
 */
function isConnectionLossError(err: unknown): boolean {
  if (isAbortError(err)) return true;
  if (err instanceof CompactionError && err.kind === 'client_abort') return true;
  if (err instanceof Error) {
    const message = err.message.toLowerCase();
    return (
      err.name === 'TypeError' ||
      message.includes('input stream') ||
      message.includes('network') ||
      message.includes('fetch') ||
      message.includes('aborted')
    );
  }
  return false;
}

/** The `compact` event's payload: the compacted history and its sizes. */
interface CompactResult {
  messages: ChatMessage[];
  stats: { oldTokenCount?: number; newTokenCount?: number };
  tokenLimit?: number;
}

/** Aims an action at the conversation the compaction was started in. */
type SessionTarget = { targetSessionId?: number };

/**
 * The checks that run before a request is opened. Returns the normalised
 * focus note (`undefined` when none was given), or `null` when the command
 * must not run — the reason has then been reported.
 */
function checkCanCompact(
  args: string,
  ctx: SlashCommandContext
): { focusNote: string | undefined } | null {
  const { addSystem, isCurrentSessionStreaming, refs } = ctx;
  if (isCurrentSessionStreaming) {
    addSystem('Stop the current response before running /compact.');
    return null;
  }
  if (isVisibleSessionCompacting(ctx)) {
    addSystem('Compaction is already in progress.');
    return null;
  }
  if (!hasSelectedModel(ctx)) {
    addSystem('Select a model before running /compact.');
    return null;
  }
  // The note after `/compact` is measured against the summariser's input
  // budget on the server, so an over-long one is refused rather than
  // truncated — the tail is where the qualification usually is. The
  // check runs here too, on the form the server will actually measure,
  // so the user is told before a request is opened.
  const focusNote = normaliseCompactionFocus(args);
  if (focusNote !== undefined && focusNote.length > COMPACT_FOCUS_MAX_CHARS) {
    addSystem(
      `The note after /compact is ${focusNote.length} characters long — the limit is ` +
        `${COMPACT_FOCUS_MAX_CHARS}. Shorten it and try again.`
    );
    return null;
  }
  // Compacting replaces the saved history with a summary of what is sent.
  if (!requireLoadedTranscript(ctx)) return null;
  if (refs.messagesRef.current.length <= 1) {
    addSystem('Nothing to compact yet — continue the conversation and try again.');
    return null;
  }
  return { focusNote };
}

/** The `/api/compact` request body for the conversation on screen. */
function buildCompactRequestBody(
  args: string,
  { refs }: SlashCommandContext,
  compactSessionId: number | null
) {
  return {
    messages: refs.messagesRef.current,
    model: refs.modelRef.current,
    providerId: refs.activeProviderIdRef.current,
    baseUrl: refs.baseUrlRef.current,
    // The conversation's compaction selection — ONE value, so the
    // server resolves it the same way it does for a chat turn.
    compaction: refs.compactionRef.current,
    // Omitted when the conversation inherits the default, so the
    // server's own body -> config resolution decides.
    compactionReasoningEffort: refs.compactionReasoningEffortRef.current ?? undefined,
    // The MAIN level, for "same as main model". Omitted when inherited.
    reasoningEffort: refs.reasoningEffortRef.current ?? undefined,
    sessionId: compactSessionId,
    // The text after `/compact`, if any: what the summary should
    // keep. Omitted entirely when absent so the request body (and
    // the prompts it produces) is unchanged for a bare `/compact`.
    ...(args ? { focus: args } : {}),
  };
}

/**
 * Puts the compacted history on screen (in the conversation it belongs to),
 * updates the token badge and reports the receipt.
 */
function applyCompactResult(
  compactData: CompactResult,
  focusNote: string | undefined,
  { dispatch, refs }: SlashCommandContext,
  toCompactSession: SessionTarget,
  addCompactSystem: (content: string) => void
): void {
  dispatch({
    type: 'SET_MESSAGES',
    messages: compactData.messages,
    ...toCompactSession,
  });
  if (typeof compactData.stats?.newTokenCount === 'number') {
    // Display against the SERVER's window when it sent one: the
    // receipt a few lines below prefers `compactData.tokenLimit`, and
    // two different limits on the same screen (a badge saying 8,192
    // and a warning saying 4,096) is a contradiction the user cannot
    // resolve. The server value is the effective (clamped) cap the
    // next turn will really use; the server's last resolved window is
    // the only fallback for an older server that does not report one.
    // The user's SETTING is not: written here it would be promoted
    // into `effectiveNumCtx` as if the server had reported it, and
    // the status bar derives the window from the setting anyway.
    const effectiveForLimit = refs.effectiveNumCtxRef.current;
    const badgeLimit =
      positiveInteger(compactData.tokenLimit) ?? positiveInteger(effectiveForLimit);
    dispatch({
      type: 'SET_TOKEN_STATS',
      stats: {
        promptEvalCount: compactData.stats.newTokenCount,
        evalCount: 0,
        totalTokens: compactData.stats.newTokenCount,
        ...(badgeLimit === null ? {} : { tokenLimit: badgeLimit }),
        // Compaction invalidates the stored breakdown's Messages slice; the
        // server clears it, and the in-memory copy is cleared here so the
        // popover shows its degraded state until the next turn reports one.
        contextBreakdown: null,
      },
      ...toCompactSession,
    });
  }
  const oldTokens = compactData.stats?.oldTokenCount;
  const newTokens = compactData.stats?.newTokenCount;
  // Compare against the server's window (the value the next turn will
  // actually use), which the server sends with this event; when it
  // does not (an older server), fall back to the window the server
  // last reported. This is a display-only check, so the worst case
  // is a slightly conservative warning.
  const capForWarning = positiveInteger(refs.effectiveNumCtxRef.current);
  const receipt = formatCompactionReceipt({
    oldTokenCount: typeof oldTokens === 'number' ? oldTokens : null,
    newTokenCount: typeof newTokens === 'number' ? newTokens : null,
    tokenLimit: positiveInteger(compactData.tokenLimit) ?? capForWarning,
    // The normalised note: the same single-line form the server put
    // into the prompt, so the quote cannot be multi-line.
    ...(focusNote === undefined ? {} : { focus: focusNote }),
  });
  addCompactSystem(receipt.text);
  if (receipt.warning !== null) {
    addCompactSystem(receipt.warning);
  }
}

/**
 * `/compact [note]`: summarises the conversation on screen on the server,
 * streaming progress, and replaces the history with the result. Cancellable
 * with the composer's Stop button.
 */
export const compactCommand: SlashCommandHandler = async (args, ctx) => {
  const checked = checkCanCompact(args, ctx);
  if (checked === null) return;
  const { focusNote } = checked;
  const {
    dispatch,
    refs,
    compactingSessionsRef,
    abortControllersRef,
    setCompactingSessions,
    loadSessions,
    loadSessionMessages,
  } = ctx;

  // Capture the session ID now, before the async fetch. If the user
  // switches sessions while compaction is in-flight, targetSessionId
  // ensures the result lands in the correct session slot rather than
  // overwriting whatever session happens to be active at resolve-time.
  const compactSessionId = refs.sessionIdRef.current;
  const compactKey = compactSessionId ?? NEW_SESSION_KEY;
  // Everything this run dispatches is aimed at the conversation it was
  // started in: progress, the receipt and any error must never land in
  // whichever conversation is on screen when they arrive.
  const toCompactSession: SessionTarget =
    compactSessionId === null ? {} : { targetSessionId: compactSessionId };
  const addCompactSystem = (content: string) =>
    dispatch({
      type: 'ADD_MESSAGE',
      message: { role: 'system', content },
      ...toCompactSession,
    });
  const markCompacting = (on: boolean) => {
    const next = new Set(compactingSessionsRef.current);
    if (on) next.add(compactKey);
    else next.delete(compactKey);
    compactingSessionsRef.current = next;
    setCompactingSessions(next);
  };
  markCompacting(true);
  // Clear any stale phases from previous compactions so the indicator
  // starts fresh.
  dispatch({ type: 'CLEAR_COMPACT_PROGRESS', ...toCompactSession });

  // Register the AbortController under THIS conversation's stream key,
  // so the Stop button (which aborts the visible conversation's
  // controller) cancels this compaction and no other.
  const abortController = new AbortController();
  const abortKey = streamKeyFor(compactSessionId);
  abortControllersRef.current.set(abortKey, abortController);
  let reader: ReadableStreamDefaultReader<EventSourceMessage> | null = null;
  // Set once the server's result has arrived: a Stop pressed after that
  // came too late to cancel anything, so it must not be reported as one.
  let resultReceived = false;
  try {
    const response = await postJson(
      '/api/compact',
      buildCompactRequestBody(args, ctx, compactSessionId),
      abortController.signal
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => null);
      throw new Error(errorData?.error ?? `HTTP ${response.status}`);
    }
    if (!response.body) throw new Error('Compaction returned no response body.');

    // Parse the SSE stream for live compaction progress updates.
    const eventStream = response.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new EventSourceParserStream());

    reader = eventStream.getReader();
    let compactData: CompactResult | null = null;
    let errorMessage: string | null = null;
    let errorKind: CompactionErrorKind;

    while (true) {
      let chunk: ReadableStreamReadResult<EventSourceMessage>;
      try {
        chunk = await reader.read();
      } catch (err) {
        // The result is in hand: a stream that dies (or a Stop that
        // lands) after it is not a failure of the compaction.
        if (resultReceived) break;
        throw err;
      }
      const { done, value } = chunk;
      if (done) break;
      const event = value.event || 'message';
      try {
        const parsed = JSON.parse(value.data);
        if (event === 'compact_progress' && typeof parsed.message === 'string') {
          dispatch({
            type: 'COMPACT_PROGRESS',
            message: parsed.message,
            ...toCompactSession,
          });
        } else if (event === 'status' && typeof parsed.tps === 'number') {
          // Live compaction speed for the t/s badge (same badge as
          // generation). Scoped to the compacting session so a
          // session switch mid-compaction cannot cross wires.
          dispatch({ type: 'SET_CURRENT_TPS', tps: parsed.tps, ...toCompactSession });
        } else if (event === 'compact' && Array.isArray(parsed.messages)) {
          compactData = parsed;
          resultReceived = true;
        } else if (event === 'error' && typeof parsed.message === 'string') {
          errorMessage = parsed.message;
          errorKind =
            parsed.kind === 'client_abort' || parsed.kind === 'llm_error' ? parsed.kind : undefined;
        }
      } catch {
        // Ignore malformed SSE frames
      }
    }
    if (errorMessage) throw new CompactionError(errorMessage, errorKind);
    if (!compactData) throw new Error('Compaction returned an invalid response.');

    applyCompactResult(compactData, focusNote, ctx, toCompactSession, addCompactSystem);
    await loadSessions();
  } catch (err) {
    if (abortController.signal.aborted && !resultReceived) {
      // The user pressed Stop (or deleted the conversation). The
      // server may have finished saving just before it saw the abort,
      // so the screen is reloaded from the database first: what it
      // shows is then what is stored, whichever way the race went.
      // The notice is added AFTER the reload, which would otherwise
      // replace it (system notices are never saved).
      if (compactSessionId !== null) {
        await loadSessionMessages(compactSessionId, false, {
          keepCurrentSession: true,
        }).catch(() => {});
      }
      addCompactSystem('Compaction cancelled.');
    } else if (isConnectionLossError(err)) {
      addCompactSystem(
        'Compaction stream was interrupted — the server may still have completed it. Reload the session to check before retrying.'
      );
    } else {
      addCompactSystem(`Compaction failed: ${describeError(err)}`);
    }
  } finally {
    // Cancel the reader so an in-flight read() unblocks if the
    // controller was aborted, then unregister.
    if (reader) {
      try {
        await reader.cancel();
      } catch {
        // Ignore — the stream may already be closed.
      }
    }
    if (abortControllersRef.current.get(abortKey) === abortController) {
      abortControllersRef.current.delete(abortKey);
    }
    markCompacting(false);
    dispatch({ type: 'CLEAR_COMPACT_PROGRESS', ...toCompactSession });
    // The badge was showing the compaction LLM's speed — clear it so
    // a stale rate does not linger after compaction ends.
    dispatch({ type: 'SET_CURRENT_TPS', tps: null, ...toCompactSession });
  }
};
