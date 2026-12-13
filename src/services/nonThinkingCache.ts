/**
 * Server-side memory of "this Ollama model cannot think".
 *
 * Ollama answers 400 `"<model>" does not support thinking` to a request whose
 * `think` is true or a level name. The adapter retries without the field and
 * records the model here, so later calls leave it out at once. In memory with a
 * 5-minute TTL, like `reasoningRequiredCache.ts`.
 */
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, number>();

function cacheKey(baseUrl: string, model: string): string {
  return [baseUrl, model].join('\u0000');
}

export function isNonThinkingMessage(message: string): boolean {
  return /does not support thinking/i.test(message);
}

export function recordNonThinking(baseUrl: string, model: string): void {
  cache.set(cacheKey(baseUrl, model), Date.now() + CACHE_TTL_MS);
}

export function isNonThinking(baseUrl: string, model: string): boolean {
  return (cache.get(cacheKey(baseUrl, model)) ?? 0) > Date.now();
}

export function clearNonThinkingCache(): void {
  cache.clear();
}
