'use client';

import { type EventSourceMessage, EventSourceParserStream } from 'eventsource-parser/stream';
import { type Dispatch, type SetStateAction, useCallback } from 'react';

import { type ChatMessage, useChat } from '@/app/lib/chatStore';
import { positiveInteger } from '@/app/lib/contextWindow';
import { fetchRequestedWindow } from '@/app/lib/numCtxClient';
import { patchProviderNumCtx } from '@/app/lib/providersClient';
import {
  saveDefaultsPatch,
  saveFailureMessage,
  saveSessionPatch,
} from '@/app/lib/sessionSelectionClient';
import { NEW_SESSION_KEY, streamKeyFor } from '@/app/lib/streamKey';
import { IMAGE_TOKEN_ESTIMATE } from '@/constants';
import { COMPACT_FOCUS_MAX_CHARS, normaliseCompactionFocus } from '@/services/compact/focus';
import { formatCompactionReceipt } from '@/services/compact/receipt';
import { formatSlashCommandHelp } from '@/services/slashCommands';
import { buildToolUseNudge } from '@/services/toolUseNudge';
import { isAbortError } from '@/util/error';

import type { StableRefs, WritableRef } from './useStableRefs';

/**
 * Sentinel key under which the in-flight /title and /dump AbortControllers
 * are registered in `abortControllersRef`. Real session IDs are positive
 * integers (the DB primary key), so a negative sentinel cannot collide.
 * `handleStop` deliberately ignores it (see `useActionHandlers`), so a Stop in
 * one conversation cannot cancel a command running for another.
 *
 * `/compact` does NOT use it: a compaction belongs to ONE conversation, so it
 * registers under that conversation's own stream key (`streamKeyFor`). That is
 * what lets the visible Stop button cancel exactly the compaction of the
 * conversation on screen, lets two conversations compact at once without
 * overwriting each other's controller, and lets deleting a conversation
 * cancel its compaction. A conversation never has a chat stream and a
 * compaction at the same time (each refuses to start while the other runs).
 */
export const COMPACTION_ABORT_KEY = Number.MIN_SAFE_INTEGER;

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

/**
 * Carries the server's own classification of a failed compaction run so the
 * UI can distinguish a client disconnect from a real pipeline failure.
 */
class CompactionError extends Error {
  readonly kind: 'client_abort' | 'llm_error' | undefined;

  constructor(message: string, kind: 'client_abort' | 'llm_error' | undefined) {
    super(message);
    this.name = 'CompactionError';
    this.kind = kind;
  }
}

interface SlashCommandDeps {
  refs: StableRefs;
  isCurrentSessionStreaming: boolean;
  compactingSessionsRef: WritableRef<ReadonlySet<number>>;
  isGeneratingTitleRef: WritableRef<boolean>;
  abortControllersRef: WritableRef<Map<number, AbortController>>;
  setCompactingSessions: Dispatch<SetStateAction<ReadonlySet<number>>>;
  setIsGeneratingTitle: Dispatch<SetStateAction<boolean>>;
  onOpenSettings: () => void;
  loadSessions: () => Promise<void>;
  /** Reloads a conversation from the database without changing the view. */
  loadSessionMessages: (
    sessionId: number,
    allowEmptyWhileStreaming?: boolean,
    options?: { keepCurrentSession?: boolean }
  ) => Promise<void>;
  sendChatMessage: (message: string) => Promise<void>;
}

/**
 * Parses and dispatches all /slash commands typed into the chat input.
 */
export function useSlashCommands({
  refs,
  isCurrentSessionStreaming,
  compactingSessionsRef,
  isGeneratingTitleRef,
  abortControllersRef,
  setCompactingSessions,
  setIsGeneratingTitle,
  onOpenSettings,
  loadSessions,
  loadSessionMessages,
  sendChatMessage,
}: SlashCommandDeps) {
  const { dispatch } = useChat();

  const parseDownloadFileName = (contentDisposition: string | null): string => {
    if (!contentDisposition) {
      return 'locopilot-history.md';
    }

    const filenameStarMatch = contentDisposition.match(/filename\*=utf-8''([^;]+)/i);
    const filenameMatch = contentDisposition.match(/filename="?([^";]+)"?/i);
    const encodedName = filenameStarMatch?.[1] ?? filenameMatch?.[1];

    if (!encodedName) {
      return 'locopilot-history.md';
    }

    try {
      return decodeURIComponent(encodedName);
    } catch {
      return encodedName;
    }
  };

  const triggerDownload = (content: string, fileName: string): void => {
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const downloadUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');

    anchor.href = downloadUrl;
    anchor.download = fileName;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';

    document.body.append(anchor);
    anchor.click();
    anchor.remove();

    globalThis.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
  };

  const readErrorMessage = async (response: Response): Promise<string> => {
    const responseText = await response.text().catch(() => '');

    try {
      const parsed = JSON.parse(responseText) as { error?: unknown };
      if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) {
        return parsed.error;
      }
    } catch {
      // Ignore JSON parse failures and fall back to the raw response body.
    }

    return responseText.trim().length > 0 ? responseText.trim() : `HTTP ${response.status}`;
  };

  const handleSlashCommand = useCallback(
    async (message: string) => {
      const parts = message.slice(1).split(' ');
      if (parts.length === 0) return;
      const command = (parts[0] ?? '').toLowerCase();
      const args = parts.slice(1).join(' ').trim();

      const addSystem = (content: string) =>
        dispatch({ type: 'ADD_MESSAGE', message: { role: 'system', content } });

      switch (command) {
        case 'help': {
          // Generated from the shared command table so /help cannot drift from
          // the dispatcher or the autocomplete list.
          addSystem(formatSlashCommandHelp());
          return;
        }

        case 'clear': {
          dispatch({ type: 'CLEAR_MESSAGES' });
          return;
        }

        case 'clear-images': {
          if (isCurrentSessionStreaming) {
            addSystem('Stop the current response before running /clear-images.');
            return;
          }

          const currentMessages = refs.messagesRef.current;
          const sessionId = refs.sessionIdRef.current;

          // Count images to report
          let removedImages = 0;
          let removedMessages = 0;
          for (const m of currentMessages) {
            if (m.images && m.images.length > 0) {
              removedImages += m.images.length;
              removedMessages += 1;
            }
          }

          if (removedImages === 0) {
            addSystem('No image attachments to clear.');
            return;
          }

          if (sessionId) {
            // Server-first: call API, then apply the server's cleaned messages
            try {
              const response = await fetch('/api/clear-images', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId }),
              });
              if (!response.ok) {
                const errText = await response.text().catch(() => `HTTP ${response.status}`);
                addSystem(`Failed to clear images on server: ${errText}`);
                return;
              }
              const data = (await response.json().catch(() => null)) as {
                messages?: ChatMessage[];
                removedImages?: number;
                removedMessages?: number;
              } | null;
              if (data && Array.isArray(data.messages)) {
                removedImages = data.removedImages ?? removedImages;
                removedMessages = data.removedMessages ?? removedMessages;
                dispatch({ type: 'SET_MESSAGES', messages: data.messages });
              } else {
                // Fallback: server didn't return messages, strip client-side
                const stripped = currentMessages.map((m) => {
                  if (m.images && m.images.length > 0) {
                    const { images: _images, ...rest } = m;
                    return rest as ChatMessage;
                  }
                  return m;
                });
                dispatch({ type: 'SET_MESSAGES', messages: stripped });
              }
            } catch (err) {
              addSystem(
                `Failed to clear images: ${err instanceof Error ? err.message : 'Unknown error'}`
              );
              return;
            }
          } else {
            // No session ID (unsaved session) — strip client-side only
            const stripped = currentMessages.map((m) => {
              if (m.images && m.images.length > 0) {
                const { images: _images, ...rest } = m;
                return rest as ChatMessage;
              }
              return m;
            });
            dispatch({ type: 'SET_MESSAGES', messages: stripped });
          }

          const freedTokens = removedImages * IMAGE_TOKEN_ESTIMATE;
          addSystem(
            `🖼️ **Cleared image attachments:** ${removedImages} image${removedImages === 1 ? '' : 's'} ` +
              `from ${removedMessages} message${removedMessages === 1 ? '' : 's'}. ` +
              `(~${freedTokens.toLocaleString()} tokens freed)`
          );
          return;
        }

        case 'new': {
          dispatch({ type: 'CLEAR_MESSAGES' });
          dispatch({ type: 'SET_CURRENT_SESSION', id: null });
          await loadSessions();
          addSystem('Started a new conversation.');
          return;
        }

        case 'settings': {
          onOpenSettings();
          addSystem('Settings opened.');
          return;
        }

        case 'sessions': {
          const sessions = refs.sessionsRef.current;
          if (sessions.length === 0) {
            addSystem('No saved sessions yet.');
          } else {
            addSystem(
              `Saved sessions:\n${sessions
                .map((s) => `[${s.id}] ${s.name} (${s.model})`)
                .join('\n')}\n\nClick a session in the sidebar to switch.`
            );
          }
          return;
        }

        case 'delete': {
          const sessions = refs.sessionsRef.current;
          if (sessions.length === 0) {
            addSystem('No saved sessions to delete.');
            return;
          }
          if (args) {
            const id = Number.parseInt(args, 10);
            if (Number.isNaN(id)) {
              addSystem('Usage: /delete <session_id>');
            } else {
              try {
                const res = await fetch(`/api/sessions/${id}`, { method: 'DELETE' });
                // fetch only rejects on network failure — a 404/500 resolves
                // normally, so the status has to be checked or the command
                // would report "Deleted session N." for a session that is
                // still there.
                if (!res.ok) {
                  throw new Error(`HTTP ${res.status}`);
                }
                await loadSessions();
                if (refs.sessionIdRef.current === id) {
                  dispatch({ type: 'CLEAR_MESSAGES' });
                  dispatch({ type: 'SET_CURRENT_SESSION', id: null });
                }
                addSystem(`Deleted session ${id}.`);
              } catch {
                addSystem(`Failed to delete session ${id}.`);
              }
            }
          } else {
            addSystem(
              `Usage: /delete <session_id>\nSessions:\n${sessions
                .map((s) => `[${s.id}] ${s.name}`)
                .join('\n')}`
            );
          }
          return;
        }

        case 'model': {
          const availableModels = refs.modelsRef.current;
          if (args) {
            const matched = availableModels.find((m) => {
              const name = typeof m === 'string' ? m : m.name;
              const displayName = typeof m === 'string' ? undefined : m.displayName;
              const term = args.toLowerCase();
              return name.toLowerCase() === term || displayName?.toLowerCase() === term;
            });
            if (matched) {
              const modelName = typeof matched === 'string' ? matched : matched.name;
              const selectedProviderId =
                typeof matched === 'string' ? undefined : matched.providerId;
              // The conversation on screen keeps the model of its own; the
              // global default follows, so the next new conversation starts
              // on it. Only the model fields are written — the reasoning
              // pins, the compaction model and its provider are untouched.
              const modelProviderId = selectedProviderId ?? refs.activeProviderIdRef.current;
              const selection = {
                model: modelName,
                providerId: modelProviderId,
                compaction: refs.compactionRef.current,
                reasoningEffort: refs.reasoningEffortRef.current,
                compactionReasoningEffort: refs.compactionReasoningEffortRef.current,
              };
              // The main model changed; the default compaction model and
              // both reasoning defaults are not touched.
              const defaults = {
                model: modelName,
                providerId: modelProviderId,
                compactionModel: refs.defaultCompactionModelRef.current,
                compactionProviderId: refs.defaultCompactionProviderIdRef.current,
                reasoningEffort: refs.defaultReasoningEffortRef.current,
                compactionReasoningEffort: refs.defaultCompactionReasoningEffortRef.current,
              };
              const sessionSaved = await saveSessionPatch(refs.sessionIdRef.current, {
                model: modelName,
                providerId: modelProviderId,
              });
              if (!sessionSaved.ok) {
                addSystem(
                  saveFailureMessage(
                    'The model could not be saved for this conversation.',
                    sessionSaved
                  )
                );
                return;
              }
              const defaultsSaved = await saveDefaultsPatch({
                model: modelName,
                providerId: modelProviderId,
              });
              if (!defaultsSaved.ok) {
                // The conversation's row IS saved, so the screen follows it
                // (the server's row is the truth) and only the global
                // default is behind.
                const sessionId = refs.sessionIdRef.current;
                if (sessionId !== null) {
                  dispatch({ type: 'APPLY_SESSION_SELECTION', sessionId, selection });
                }
                addSystem(
                  saveFailureMessage(
                    'The model was set for this conversation, but the default for new chats could not be saved.',
                    defaultsSaved
                  )
                );
                return;
              }
              dispatch({
                type: 'SET_SESSION_SELECTION',
                selection,
                defaults,
              });
              addSystem(
                `Model set to ${typeof matched === 'string' ? matched : (matched.displayName ?? matched.name)}`
              );
            } else {
              addSystem(`Model "${args}" not found. Use /model to see available models.`);
            }
          } else {
            const modelNames = availableModels.map((m) =>
              typeof m === 'string'
                ? m
                : `${m.displayName ?? m.name}${m.displayName ? ` (${m.name})` : ''}`
            );
            addSystem(
              `Available models:\n${
                modelNames.length > 0
                  ? modelNames.map((m) => `- ${m}`).join('\n')
                  : 'No models loaded yet.'
              }`
            );
          }
          return;
        }

        case 'compact': {
          const currentMessages = refs.messagesRef.current;
          if (isCurrentSessionStreaming) {
            addSystem('Stop the current response before running /compact.');
            return;
          }
          if (compactingSessionsRef.current.has(refs.sessionIdRef.current ?? NEW_SESSION_KEY)) {
            addSystem('Compaction is already in progress.');
            return;
          }
          if (!refs.modelRef.current.trim()) {
            addSystem('Select a model before running /compact.');
            return;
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
            return;
          }
          if (currentMessages.length <= 1) {
            addSystem('Nothing to compact yet — continue the conversation and try again.');
            return;
          }

          // Capture the session ID now, before the async fetch. If the user
          // switches sessions while compaction is in-flight, targetSessionId
          // ensures the result lands in the correct session slot rather than
          // overwriting whatever session happens to be active at resolve-time.
          const compactSessionId = refs.sessionIdRef.current;
          const compactKey = compactSessionId ?? NEW_SESSION_KEY;
          // Everything this run dispatches is aimed at the conversation it was
          // started in: progress, the receipt and any error must never land in
          // whichever conversation is on screen when they arrive.
          const toCompactSession =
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
            const response = await fetch('/api/compact', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                messages: currentMessages,
                model: refs.modelRef.current,
                providerId: refs.activeProviderIdRef.current,
                baseUrl: refs.baseUrlRef.current,
                // The conversation's compaction selection — ONE value, so the
                // server resolves it the same way it does for a chat turn.
                compaction: refs.compactionRef.current,
                // Omitted when the conversation inherits the default, so the
                // server's own body -> config resolution decides.
                compactionReasoningEffort: refs.compactionReasoningEffortRef.current ?? undefined,
                sessionId: compactSessionId,
                // The text after `/compact`, if any: what the summary should
                // keep. Omitted entirely when absent so the request body (and
                // the prompts it produces) is unchanged for a bare `/compact`.
                ...(args ? { focus: args } : {}),
              }),
              signal: abortController.signal,
            });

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
            let compactData: {
              messages: ChatMessage[];
              stats: { oldTokenCount?: number; newTokenCount?: number };
              tokenLimit?: number;
            } | null = null;
            let errorMessage: string | null = null;
            let errorKind: 'client_abort' | 'llm_error' | undefined;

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
                  dispatch({
                    type: 'SET_CURRENT_TPS',
                    tps: parsed.tps,
                    ...(compactSessionId === null ? {} : { targetSessionId: compactSessionId }),
                  });
                } else if (event === 'compact' && Array.isArray(parsed.messages)) {
                  compactData = parsed;
                  resultReceived = true;
                } else if (event === 'error' && typeof parsed.message === 'string') {
                  errorMessage = parsed.message;
                  errorKind =
                    parsed.kind === 'client_abort' || parsed.kind === 'llm_error'
                      ? parsed.kind
                      : undefined;
                }
              } catch {
                // Ignore malformed SSE frames
              }
            }
            if (errorMessage) throw new CompactionError(errorMessage, errorKind);
            if (!compactData) throw new Error('Compaction returned an invalid response.');

            dispatch({
              type: 'SET_MESSAGES',
              messages: compactData.messages as ChatMessage[],
              ...(compactSessionId === null ? {} : { targetSessionId: compactSessionId }),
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
                },
                ...(compactSessionId === null ? {} : { targetSessionId: compactSessionId }),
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
              addCompactSystem(
                `Compaction failed: ${err instanceof Error ? err.message : 'Unknown error'}`
              );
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
            dispatch({
              type: 'SET_CURRENT_TPS',
              tps: null,
              ...(compactSessionId === null ? {} : { targetSessionId: compactSessionId }),
            });
          }
          return;
        }

        case 'title': {
          const currentMessages = refs.messagesRef.current;
          if (isCurrentSessionStreaming) {
            addSystem('Stop the current response before running /title.');
            return;
          }
          if (compactingSessionsRef.current.has(refs.sessionIdRef.current ?? NEW_SESSION_KEY)) {
            addSystem('Wait for compaction to finish before running /title.');
            return;
          }
          if (isGeneratingTitleRef.current) {
            addSystem('Title generation is already in progress.');
            return;
          }
          if (!refs.modelRef.current.trim()) {
            addSystem('Select a model before running /title.');
            return;
          }
          const nonSystemMessages = currentMessages.filter((m: ChatMessage) => m.role !== 'system');
          if (nonSystemMessages.length <= 1) {
            addSystem('Not enough conversation history to generate a title yet.');
            return;
          }
          if (!refs.sessionIdRef.current) {
            addSystem(
              'This conversation does not have a saved session yet. Send a message and wait for the reply first.'
            );
            return;
          }

          isGeneratingTitleRef.current = true;
          setIsGeneratingTitle(true);

          // Register an AbortController under a sentinel key so the Stop
          // button can cancel title generation alongside chat streams.
          const abortController = new AbortController();
          abortControllersRef.current.set(COMPACTION_ABORT_KEY, abortController);
          try {
            const response = await fetch('/api/title', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: refs.modelRef.current,
                providerId: refs.activeProviderIdRef.current,
                baseUrl: refs.baseUrlRef.current,
                // The conversation's compaction selection — ONE value. The
                // title route runs the compaction model, so it resolves the
                // same selection a chat turn would.
                compaction: refs.compactionRef.current,
                sessionId: refs.sessionIdRef.current,
                think: refs.thinkingEnabledRef.current,
                // Title generation runs the COMPACTION model, so it uses
                // that model's level. Omitted when the conversation inherits
                // the default, which the server then resolves.
                compactionReasoningEffort: refs.compactionReasoningEffortRef.current ?? undefined,
              }),
              signal: abortController.signal,
            });

            const data = await response.json().catch(() => null);
            if (!response.ok) throw new Error(data?.error ?? `HTTP ${response.status}`);
            if (typeof data?.title !== 'string' || data.title.trim().length === 0) {
              throw new Error('Title generation returned an invalid title.');
            }

            await loadSessions();
          } catch (err) {
            if (!isAbortError(err)) {
              dispatch({
                type: 'SET_ERROR',
                error: `Title generation failed: ${err instanceof Error ? err.message : 'Unknown error'}`,
              });
            }
          } finally {
            if (abortControllersRef.current.get(COMPACTION_ABORT_KEY) === abortController) {
              abortControllersRef.current.delete(COMPACTION_ABORT_KEY);
            }
            isGeneratingTitleRef.current = false;
            setIsGeneratingTitle(false);
          }
          return;
        }

        case 'dump': {
          const currentMessages = refs.messagesRef.current;
          if (isCurrentSessionStreaming) {
            addSystem('Stop the current response before running /dump.');
            return;
          }
          if (compactingSessionsRef.current.has(refs.sessionIdRef.current ?? NEW_SESSION_KEY)) {
            addSystem('Wait for compaction to finish before running /dump.');
            return;
          }
          if (isGeneratingTitleRef.current) {
            addSystem('Wait for title generation to finish before running /dump.');
            return;
          }
          if (!refs.modelRef.current.trim()) {
            addSystem('Select a model before running /dump.');
            return;
          }

          // Register an AbortController under a sentinel key so the Stop
          // button can cancel /dump alongside chat streams.
          const abortController = new AbortController();
          abortControllersRef.current.set(COMPACTION_ABORT_KEY, abortController);
          try {
            const response = await fetch('/api/dump', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                messages: currentMessages,
                model: refs.modelRef.current,
                providerId: refs.activeProviderIdRef.current,
                baseUrl: refs.baseUrlRef.current,
                sessionId: refs.sessionIdRef.current,
              }),
              signal: abortController.signal,
            });

            if (!response.ok) {
              throw new Error(await readErrorMessage(response));
            }
            if (abortController.signal.aborted) {
              return;
            }

            const markdown = await response.text();
            const fileName = parseDownloadFileName(response.headers.get('content-disposition'));
            triggerDownload(markdown, fileName);
          } catch (err) {
            if (!isAbortError(err)) {
              addSystem(
                `Conversation dump failed: ${err instanceof Error ? err.message : 'Unknown error'}`
              );
            }
          } finally {
            if (abortControllersRef.current.get(COMPACTION_ABORT_KEY) === abortController) {
              abortControllersRef.current.delete(COMPACTION_ABORT_KEY);
            }
          }
          return;
        }

        case 'nudge': {
          await sendChatMessage(buildToolUseNudge(refs.yoloRef.current));
          return;
        }

        case 'mcp': {
          const subCommand = (args.split(' ')[0] ?? '').toLowerCase();
          if (subCommand === 'reload') {
            try {
              const response = await fetch('/api/mcp', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'reload' }),
              });
              if (!response.ok) {
                throw new Error(await readErrorMessage(response));
              }
              addSystem('🔄 MCP servers reloaded.');
            } catch (err) {
              addSystem(
                `MCP reload failed: ${err instanceof Error ? err.message : 'Unknown error'}`
              );
            }
            return;
          }
          if (subCommand === 'auth') {
            const target = args.split(' ').slice(1).join(' ').trim();
            if (!target) {
              addSystem(
                'Usage: /mcp auth <server>\n\nRe-authenticates the named MCP server with OAuth 2.1 + PKCE. The auth URL is printed to the locopilot dev-server stderr; if you are running the chat UI, the "needs auth" pill in the MCP tab is also a click-to-authenticate shortcut.'
              );
              return;
            }
            // Bug #11 fix: client-side server-name validation
            // mirrors the API route's `VALID_NAME_REGEX` so a
            // typo gives an immediate, in-context error rather
            // than a 400 round-trip. The API also validates,
            // so this is belt-and-suspenders.
            if (!/^[\w-]+$/i.test(target)) {
              addSystem(
                `MCP auth failed: server name "${target}" is invalid (must match /^[a-z0-9_-]+$/i).`
              );
              return;
            }
            try {
              const response = await fetch('/api/mcp/auth', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ server: target }),
              });
              const data = (await response.json().catch(() => ({}))) as {
                ok?: boolean;
                error?: string;
                connected?: boolean;
                authUrl?: string;
              };
              if (!response.ok || data.ok !== true) {
                throw new Error(data.error ?? `HTTP ${response.status}`);
              }
              if (data.connected === true) {
                addSystem(`✅ MCP server "${target}" authenticated and connected.`);
              } else {
                // F9: the auth flow now runs in the background and the route
                // returns the authorization URL, so show it inline instead of
                // sending the user hunting through the dev-server stderr.
                const authUrlLine = data.authUrl
                  ? `Open this URL to approve access:\n${data.authUrl}\n`
                  : '';
                addSystem(
                  `🔐 MCP server "${target}" requires authorization.\n${authUrlLine}The connection will retry automatically once you approve.`
                );
              }
            } catch (err) {
              addSystem(`MCP auth failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
            }
            return;
          }
          if (subCommand && subCommand !== 'list') {
            addSystem(
              'Usage: /mcp [list|reload|auth <server>]\n\n/mcp list   - show configured servers and their tools\n/mcp reload - close all clients and re-read mcp.json\n/mcp auth <server> - re-authenticate an OAuth-protected server'
            );
            return;
          }
          try {
            // F7: eager connect is now opt-in server-side, so the
            // discovery path must ask for it explicitly — otherwise a fresh
            // process would render every server with an empty tool list.
            const response = await fetch('/api/mcp?eager=1', { method: 'GET' });
            if (!response.ok) {
              throw new Error(await readErrorMessage(response));
            }
            const data = (await response.json()) as {
              servers?: Array<{
                name: string;
                status: string;
                transport: string;
                description?: string;
                lastError?: string;
                toolCount: number;
                tools: Array<{ name: string; description?: string; fullName: string }>;
                authUrl?: string;
              }>;
            };
            const servers = data.servers ?? [];
            if (servers.length === 0) {
              addSystem(
                'No MCP servers configured. Add a `mcpServers` block to `~/.locopilot/mcp.json` to get started.'
              );
              return;
            }
            const lines: string[] = ['MCP servers (from ~/.locopilot/mcp.json):'];
            for (const server of servers) {
              const statusEmoji =
                server.status === 'connected'
                  ? '🟢'
                  : server.status === 'connecting'
                    ? '🟡'
                    : server.status === 'error'
                      ? '🔴'
                      : server.status === 'auth_required'
                        ? '🔐'
                        : server.status === 'not_loaded'
                          ? '⚪'
                          : '⚪';
              const desc = server.description ? ` — ${server.description}` : '';
              lines.push(
                `  ${statusEmoji} ${server.name} [${server.transport}] (${server.status}, ${server.toolCount} tool${server.toolCount === 1 ? '' : 's'})${desc}`
              );
              if (server.lastError) {
                lines.push(`      last error: ${server.lastError}`);
              }
              if (server.status === 'auth_required') {
                lines.push(`      run /mcp auth ${server.name} to re-authenticate`);
              }
              for (const tool of server.tools) {
                const toolDesc = tool.description ? ` — ${tool.description}` : '';
                lines.push(`      • ${tool.fullName}${toolDesc}`);
              }
            }
            lines.push(
              '\nUse /mcp reload after editing mcp.json to apply changes.',
              'Use /mcp auth <server> to re-authenticate an OAuth-protected server.'
            );
            addSystem(lines.join('\n'));
          } catch (err) {
            addSystem(`MCP list failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
          }
          return;
        }

        case 'ctx': {
          const size = Number.parseInt(args, 10);
          if (!args || Number.isNaN(size) || size <= 0) {
            addSystem('Usage: /ctx <size> (e.g., /ctx 8192)');
          } else {
            // Save FIRST, then update the page: changing `requestedNumCtx` makes
            // the page ask the server for the window again, and that answer must
            // read the setting that was just saved, not the old one.
            //
            // A provider with a window of its own outranks the global one, so
            // for such a provider the number is saved ON the provider: saving
            // the global window would report success and change nothing.
            const providerId = refs.activeProviderIdRef.current;
            const inForce = await fetchRequestedWindow(refs.modelRef.current, providerId);
            if (inForce?.requestedFrom === 'provider' && providerId) {
              try {
                const saved = await patchProviderNumCtx(providerId, size);
                if (!saved.ok) {
                  addSystem(`Context size was not saved: ${saved.message}`);
                  return;
                }
              } catch (err) {
                addSystem(
                  `Context size was not saved: ${err instanceof Error ? err.message : 'Unknown error'}`
                );
                return;
              }
              dispatch({ type: 'SET_PROVIDER_NUMCTX', providerId, numCtx: size });
              addSystem(`Context size set to ${size} for the current provider`);
              return;
            }
            try {
              const response = await fetch('/api/config', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ numCtx: size }),
              });
              if (!response.ok) {
                addSystem(`Context size was not saved (HTTP ${response.status}).`);
                return;
              }
            } catch (err) {
              addSystem(
                `Context size was not saved: ${err instanceof Error ? err.message : 'Unknown error'}`
              );
              return;
            }
            dispatch({ type: 'SET_CONFIG', config: { requestedNumCtx: size } });
            addSystem(`Context size set to ${size}`);
          }
          return;
        }

        default: {
          // Unreachable from the composer: `classifySlashInput` only routes
          // names that exist in SLASH_COMMANDS. Kept as a guard so a new
          // command added to the table without a `case` fails loudly here
          // instead of silently doing nothing.
          addSystem(`Unknown command: /${command}. Type /help for available commands.`);
          return;
        }
      }
    },
    [
      dispatch,
      refs,
      isCurrentSessionStreaming,
      compactingSessionsRef,
      isGeneratingTitleRef,
      abortControllersRef,
      setCompactingSessions,
      setIsGeneratingTitle,
      onOpenSettings,
      loadSessions,
      sendChatMessage,
    ]
  );

  return { handleSlashCommand };
}
