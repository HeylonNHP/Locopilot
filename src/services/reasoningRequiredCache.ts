/**
 * Server-side memory of "this model cannot run with reasoning switched off".
 *
 * Some OpenAI-compatible endpoints (OpenRouter's `z-ai/glm-5.3-flash`,
 * `recursive/flint-v1.1:free`) answer HTTP 400 "Reasoning is mandatory for
 * this endpoint and cannot be disabled" to a request that carries
 * `reasoning: { effort: 'none' }`. Locopilot sends exactly that for every call
 * whose reasoning level is `off`, which is the default for compaction, so
 * auto-compaction failed and a sub-agent over its window was stopped.
 *
 * The adapter retries such a request once with the lowest real effort and
 * records the verdict here, so later calls from any caller (compaction,
 * sub-agents, title generation) skip the failed first attempt. The cache is in
 * memory with a 5-minute TTL, like `samplingParamsCache.ts`.
 */

import type { LlmProvider } from '@/types/chatConfig';

/** The lowest effort that still counts as reasoning. */
export const MINIMUM_REASONING_EFFORT = 'low';

const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, number>();

function cacheKey(baseUrl: string, provider: LlmProvider | undefined, model: string): string {
  return [baseUrl, provider ?? '', model].join('\u0000');
}

/** True when the 400 message says the endpoint requires reasoning. */
export function isReasoningMandatoryMessage(message: string): boolean {
  return /reasoning\s+(?:is|are)\s+(?:mandatory|required)|reasoning\s+(?:cannot|can't|can not)\s+be\s+disabled|cannot\s+disable\s+reasoning/i.test(
    message
  );
}

export function recordReasoningRequired(
  baseUrl: string,
  model: string,
  provider?: LlmProvider
): void {
  cache.set(cacheKey(baseUrl, provider, model), Date.now() + CACHE_TTL_MS);
}

export function isReasoningRequired(
  baseUrl: string,
  model: string,
  provider?: LlmProvider
): boolean {
  const key = cacheKey(baseUrl, provider, model);
  const expiresAt = cache.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt <= Date.now()) {
    cache.delete(key);
    return false;
  }
  return true;
}

export function clearReasoningRequiredCache(): void {
  cache.clear();
}
