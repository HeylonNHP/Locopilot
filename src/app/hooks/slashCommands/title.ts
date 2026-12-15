import type { ChatMessage } from '@/app/lib/chatStore';

import { describeError, isAbortError } from '@/util/error';

import type { SlashCommandContext, SlashCommandHandler } from './types';

import { COMPACTION_ABORT_KEY } from './abortKeys';
import { hasSelectedModel, isVisibleSessionCompacting, postJson } from './shared';

/** Reports why `/title` cannot run now, or returns true when it can. */
function canGenerateTitle(ctx: SlashCommandContext): boolean {
  const { addSystem, isCurrentSessionStreaming, isGeneratingTitleRef, refs } = ctx;
  if (isCurrentSessionStreaming) {
    addSystem('Stop the current response before running /title.');
    return false;
  }
  if (isVisibleSessionCompacting(ctx)) {
    addSystem('Wait for compaction to finish before running /title.');
    return false;
  }
  if (isGeneratingTitleRef.current) {
    addSystem('Title generation is already in progress.');
    return false;
  }
  if (!hasSelectedModel(ctx)) {
    addSystem('Select a model before running /title.');
    return false;
  }
  const nonSystemMessages = refs.messagesRef.current.filter(
    (m: ChatMessage) => m.role !== 'system'
  );
  if (nonSystemMessages.length <= 1) {
    addSystem('Not enough conversation history to generate a title yet.');
    return false;
  }
  if (!refs.sessionIdRef.current) {
    addSystem(
      'This conversation does not have a saved session yet. Send a message and wait for the reply first.'
    );
    return false;
  }
  return true;
}

/** `/title`: asks the server to regenerate the conversation's title. */
export const titleCommand: SlashCommandHandler = async (_args, ctx) => {
  if (!canGenerateTitle(ctx)) return;
  const { dispatch, refs, isGeneratingTitleRef, setIsGeneratingTitle, abortControllersRef } = ctx;

  isGeneratingTitleRef.current = true;
  setIsGeneratingTitle(true);

  // Register an AbortController under a sentinel key so the Stop
  // button can cancel title generation alongside chat streams.
  const abortController = new AbortController();
  abortControllersRef.current.set(COMPACTION_ABORT_KEY, abortController);
  try {
    const response = await postJson(
      '/api/title',
      {
        model: refs.modelRef.current,
        providerId: refs.activeProviderIdRef.current,
        baseUrl: refs.baseUrlRef.current,
        // The conversation's compaction selection — ONE value. The
        // title route runs the compaction model, so it resolves the
        // same selection a chat turn would.
        compaction: refs.compactionRef.current,
        sessionId: refs.sessionIdRef.current,
        // Title generation runs the COMPACTION model, so it uses
        // that model's level. Omitted when the conversation inherits
        // the default, which the server then resolves.
        compactionReasoningEffort: refs.compactionReasoningEffortRef.current ?? undefined,
        // The MAIN level, for "same as main model". Omitted when inherited.
        reasoningEffort: refs.reasoningEffortRef.current ?? undefined,
      },
      abortController.signal
    );

    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.error ?? `HTTP ${response.status}`);
    if (typeof data?.title !== 'string' || data.title.trim().length === 0) {
      throw new Error('Title generation returned an invalid title.');
    }

    await ctx.loadSessions();
  } catch (err) {
    if (!isAbortError(err)) {
      dispatch({ type: 'SET_ERROR', error: `Title generation failed: ${describeError(err)}` });
    }
  } finally {
    if (abortControllersRef.current.get(COMPACTION_ABORT_KEY) === abortController) {
      abortControllersRef.current.delete(COMPACTION_ABORT_KEY);
    }
    isGeneratingTitleRef.current = false;
    setIsGeneratingTitle(false);
  }
};
