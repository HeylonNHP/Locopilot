/**
 * Server-side cache of "does this endpoint accept media inside a tool result?".
 *
 * WHY this exists: the Responses API lets a tool result carry its media.
 * The `function_call_output` item's `output` may be a LIST of
 * `input_text` / `input_image` parts instead of a plain string, and that
 * is the ONLY way a model can see an image a tool produced — the Chat
 * Completions `role: "tool"` message cannot carry one, and a plain string
 * cannot either.
 *
 * Not every compatible gateway implements that shape. Some accept it
 * (OpenAI, OpenRouter, llama.cpp); others answer HTTP 400 to it, and some
 * drop the parts and show the model only the text. A 400 is the only
 * signal a provider gives, so the adapter re-issues the request once
 * WITHOUT the media and remembers the verdict here — the same shape as the
 * sampling-parameter cache (`samplingParamsCache.ts`), for the same reason.
 *
 * Keyed on (baseUrl, provider, modelName): the verdict is really a
 * property of the server implementation, but one gateway can route
 * different models to different backends, so the model is part of the key.
 *
 * In memory with a 5-minute TTL, like the sibling caches.
 */

import type { LlmProvider } from '@/types/chatConfig';

/**
 * The verdict. `'supported'` means the endpoint takes the multimodal
 * `function_call_output` content list; `'unsupported'` means it answered
 * HTTP 400 to it, and the media must be dropped from the request.
 */
export type ToolMediaSupportState = 'supported' | 'unsupported';

interface CacheEntry {
  state: ToolMediaSupportState;
  /** Epoch ms after which the entry is stale. */
  expiresAt: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes — matches visionCache.ts
const cache = new Map<string, CacheEntry>();

function cacheKey(
  baseUrl: string,
  provider: LlmProvider | undefined,
  modelName: string
): string {
  // NUL separators so a model name or provider containing the separator
  // cannot collide, and the provider is part of the key because two
  // providers can point at the same host.
  return `${baseUrl}\0${provider ?? ''}\0${modelName}`;
}

/** Test helper: drop all cached tool-media verdicts. */
export function clearToolMediaCache(): void {
  cache.clear();
}

/**
 * Invalidate cached tool-media verdicts so the next request re-tries the
 * multimodal tool-result shape instead of inheriting a stale verdict.
 * Use this when the model, the baseUrl or the provider changes.
 *
 * - If `baseUrl` and `modelName` are both provided, only the one matching
 *   entry is removed.
 * - If only `baseUrl` is provided, every entry for that URL is removed.
 * - If neither is provided, the entire cache is cleared.
 */
export function invalidateToolMediaCache(
  baseUrl?: string,
  modelName?: string,
  provider?: LlmProvider
): void {
  if (baseUrl === undefined && modelName === undefined) {
    cache.clear();
    return;
  }
  if (modelName === undefined) {
    for (const key of cache.keys()) {
      if (key.startsWith(`${baseUrl}\0`)) {
        cache.delete(key);
      }
    }
    return;
  }
  if (provider === undefined) {
    const prefix = `${baseUrl}\0`;
    const suffix = `\0${modelName}`;
    for (const key of cache.keys()) {
      if (key.startsWith(prefix) && key.endsWith(suffix)) {
        cache.delete(key);
      }
    }
    return;
  }
  cache.delete(cacheKey(baseUrl!, provider, modelName));
}

/**
 * Record that an endpoint answered HTTP 400 to the multimodal tool-result
 * shape, so later requests drop the media instead of trying it again.
 * The TTL is reset to 5 minutes from now.
 */
export function recordDiscoveredNoToolMedia(
  baseUrl: string,
  modelName: string,
  provider: LlmProvider = 'openai-compatible',
  now: number = Date.now()
): void {
  cache.set(cacheKey(baseUrl, provider, modelName), {
    state: 'unsupported',
    expiresAt: now + CACHE_TTL_MS,
  });
}

/**
 * The verdict for a (baseUrl, provider, model) triple.
 *
 * Optimistic by default: the media is sent, and a 400 teaches the cache
 * otherwise. Only a rejection is stored, so the map holds the endpoints
 * that pushed back and nothing else.
 */
export function resolveToolMediaSupport(
  baseUrl: string,
  modelName: string,
  provider: LlmProvider = 'openai-compatible',
  now: number = Date.now()
): ToolMediaSupportState {
  const entry = cache.get(cacheKey(baseUrl, provider, modelName));
  if (!entry || entry.expiresAt <= now) {
    return 'supported';
  }
  return entry.state;
}
