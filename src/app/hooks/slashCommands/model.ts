import {
  saveDefaultsPatch,
  saveFailureMessage,
  saveSessionPatch,
} from '@/app/lib/sessionSelectionClient';

import type { SlashCommandContext, SlashCommandHandler } from './types';

type ModelEntry = SlashCommandContext['refs']['modelsRef']['current'][number];

const modelName = (m: ModelEntry): string => (typeof m === 'string' ? m : m.name);

/** The name `/model` shows for an entry: its display name, else its name. */
const modelLabel = (m: ModelEntry): string =>
  typeof m === 'string' ? m : (m.displayName ?? m.name);

/** The available-models line: the display name, with the name in brackets. */
const modelListLine = (m: ModelEntry): string =>
  typeof m === 'string' ? m : `${m.displayName ?? m.name}${m.displayName ? ` (${m.name})` : ''}`;

/** The model whose name or display name is `term`, case-insensitively. */
function findModel(models: readonly ModelEntry[], term: string): ModelEntry | undefined {
  const wanted = term.toLowerCase();
  return models.find((m) => {
    const displayName = typeof m === 'string' ? undefined : m.displayName;
    return modelName(m).toLowerCase() === wanted || displayName?.toLowerCase() === wanted;
  });
}

function listModels({ addSystem, refs }: SlashCommandContext): void {
  const modelNames = refs.modelsRef.current.map(modelListLine);
  addSystem(
    `Available models:\n${
      modelNames.length > 0 ? modelNames.map((m) => `- ${m}`).join('\n') : 'No models loaded yet.'
    }`
  );
}

/**
 * Pins `matched` on the conversation on screen and makes it the default for
 * new chats. The conversation's row is saved first: it is the truth the
 * screen follows.
 */
async function selectModel(matched: ModelEntry, ctx: SlashCommandContext): Promise<void> {
  const { addSystem, dispatch, refs } = ctx;
  const name = modelName(matched);
  const selectedProviderId = typeof matched === 'string' ? undefined : matched.providerId;
  // The conversation on screen keeps the model of its own; the
  // global default follows, so the next new conversation starts
  // on it. Only the model fields are written — the reasoning
  // pins, the compaction model and its provider are untouched.
  const modelProviderId = selectedProviderId ?? refs.activeProviderIdRef.current;
  const selection = {
    model: name,
    providerId: modelProviderId,
    compaction: refs.compactionRef.current,
    reasoningEffort: refs.reasoningEffortRef.current,
    compactionReasoningEffort: refs.compactionReasoningEffortRef.current,
  };
  // The main model changed; the default compaction model and
  // both reasoning defaults are not touched.
  const defaults = {
    model: name,
    providerId: modelProviderId,
    compactionModel: refs.defaultCompactionModelRef.current,
    compactionProviderId: refs.defaultCompactionProviderIdRef.current,
    reasoningEffort: refs.defaultReasoningEffortRef.current,
    compactionReasoningEffort: refs.defaultCompactionReasoningEffortRef.current,
  };
  const sessionSaved = await saveSessionPatch(refs.sessionIdRef.current, {
    model: name,
    providerId: modelProviderId,
  });
  if (!sessionSaved.ok) {
    addSystem(
      saveFailureMessage('The model could not be saved for this conversation.', sessionSaved)
    );
    return;
  }
  const defaultsSaved = await saveDefaultsPatch({ model: name, providerId: modelProviderId });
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
  dispatch({ type: 'SET_SESSION_SELECTION', selection, defaults });
  addSystem(`Model set to ${modelLabel(matched)}`);
}

/** `/model` lists the models; `/model <name>` switches to one. */
export const modelCommand: SlashCommandHandler = async (args, ctx) => {
  if (!args) {
    listModels(ctx);
    return;
  }
  const matched = findModel(ctx.refs.modelsRef.current, args);
  if (matched === undefined) {
    ctx.addSystem(`Model "${args}" not found. Use /model to see available models.`);
    return;
  }
  await selectModel(matched, ctx);
};
