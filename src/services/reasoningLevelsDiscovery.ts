/**
 * Server side of level discovery: reads one model's published levels and
 * remembers them per (base URL, provider, model).
 *
 * The model-list route calls it. A model with no published list, or whose
 * request failed, is `undefined` and is not remembered, so the next model-list
 * fetch asks again.
 */
import type { LlmProvider } from '@/types/chatConfig';

import type { LlmModel, LlmModelInfo, LlmRequestContext } from './llm';

import { fetchLlamaCppChatTemplateCaps } from './adapters/openaiCompatibleAdapter';
import {
  levelsFromLlamaCppCaps,
  levelsFromOllamaThinking,
  levelsFromOpenRouterReasoning,
  type ReasoningLevels,
} from './reasoningLevels';

const cache = new Map<string, ReasoningLevels>();

function cacheKey(baseUrl: string, provider: LlmProvider | undefined, model: string): string {
  return [baseUrl, provider ?? '', model].join('\u0000');
}

/** The levels last discovered for a model, without asking the provider. */
export function peekReasoningLevels(
  baseUrl: string,
  provider: LlmProvider | undefined,
  model: string
): ReasoningLevels | undefined {
  return cache.get(cacheKey(baseUrl, provider, model));
}

export function clearReasoningLevelsCache(): void {
  cache.clear();
}

async function readLevels(
  ctx: LlmRequestContext,
  model: LlmModel,
  modelInfo: LlmModelInfo | undefined
): Promise<ReasoningLevels | undefined> {
  if (ctx.provider !== 'openai-compatible') {
    return levelsFromOllamaThinking(modelInfo?.thinking);
  }
  const published = levelsFromOpenRouterReasoning(model.reasoning);
  if (published) return published;
  // `/props` is llama.cpp only: elsewhere it is a wasted request with a key.
  if (model.details?.parent_model !== 'llamacpp') return undefined;
  // A router lists unloaded models too. Never ask about one: opening the model
  // list must not start loading it.
  const status = (model.status as { value?: unknown } | undefined)?.value;
  if (status !== undefined && status !== 'loaded') return undefined;
  return levelsFromLlamaCppCaps(await fetchLlamaCppChatTemplateCaps(ctx, model.name));
}

export async function discoverReasoningLevels(
  ctx: LlmRequestContext,
  model: LlmModel,
  modelInfo: LlmModelInfo | undefined
): Promise<ReasoningLevels | undefined> {
  const key = cacheKey(ctx.baseUrl, ctx.provider, model.name);
  // Ollama's list is in `/api/show`. If that request failed, nothing was
  // read, so what was read before still stands.
  if (ctx.provider !== 'openai-compatible' && !modelInfo) return cache.get(key);
  try {
    const levels = await readLevels(ctx, model, modelInfo);
    if (levels) cache.set(key, levels);
    else cache.delete(key);
    return levels;
  } catch {
    return cache.get(key);
  }
}
