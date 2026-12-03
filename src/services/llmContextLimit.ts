/**
 * Shared utilities for discovering and parsing an LLM model's maximum
 * context-window size (in tokens).
 *
 * The cap is needed because the client UI wants to:
 *   - clamp the user-configured `numCtx` against whatever the model will
 *     actually accept, so the chat request doesn't fail with a 400;
 *   - report a token-budget percentage to the user that reflects what the
 *     model will really do, not what the user typed into Settings.
 *
 * Discovery happens in three places, in this order of authority:
 *
 *   1. Proactive — `getLlmModelContextLimit` (per-adapter, walks the
 *      model-info payload).
 *   2. Reactive — `parseContextLimitFromError` parses the model cap out
 *      of an OpenAI-compatible 400 error body when a request was sent
 *      with a `numCtx` the model rejected.
 *   3. Hard-coded — the title-generation route uses a constant
 *      unrelated to the model (see titleGeneration.ts).
 *
 * This module holds (1) and (2) so they can be tested and reused without
 * depending on a specific adapter's request handler.
 */

import type { LlmModelInfo } from './adapters/llmAdapter';

/**
 * Keys (at any nesting level) whose value should be treated as the
 * model's context-window size. The `(?:^|[._])` prefix is intentional:
 * Ollama reports e.g. `llama.context_length` and we want the dotted form
 * to match.
 *
 * `max_context_length` is also accepted because some OpenAI-compatible
 * providers (LM Studio) advertise it that way.
 *
 * `n_ctx` and `n_ctx_train` are llama.cpp's own field names. llama-server's
 * `/v1/models` entry carries a `meta` object for the currently loaded model
 * — `meta.n_ctx` is the served `--ctx-size` and `meta.n_ctx_train` is the
 * GGUF training window. Without these two keys the object walk found nothing
 * behind a llama.cpp-backed provider, the cap resolved to `null`, and
 * the resolver fell back to the *requested* numCtx: a
 * 1,000,000-token setting therefore survived against a server that only
 * accepts 262,144 tokens.
 */
export const CONTEXT_LIMIT_KEY_PATTERN =
  /(?:^|[._])(?:context_length|num_ctx|context_window|max_position_embeddings|max_sequence_length|max_context_length|n_ctx|n_ctx_train)$/i;

/**
 * Relative authority of the keys matched by {@link CONTEXT_LIMIT_KEY_PATTERN}
 * when one payload contains more than one of them.
 *
 * `n_ctx` (rank 2) is llama.cpp's *served* window — the exact size
 * llama-server accepts for a request — so it outranks every training-time or
 * Modelfile-declared value. `n_ctx_train` (rank 0) is the weakest signal: a
 * RoPE/yarn-extended server routinely serves *more* than the GGUF training
 * window, and a deliberately reduced `--ctx-size` serves *less*, so the
 * training value must never win over an explicit served or declared size.
 *
 * Every standard key shares rank 1, which preserves the historical "first
 * match in `Object.entries` order wins" behaviour for all payloads that
 * contain no `n_ctx`/`n_ctx_train` key.
 */
const CONTEXT_LIMIT_KEY_RANK_N_CTX_SERVED = 2;
const CONTEXT_LIMIT_KEY_RANK_STANDARD = 1;
const CONTEXT_LIMIT_KEY_RANK_N_CTX_TRAIN = 0;

/**
 * Rank for a key that matches {@link CONTEXT_LIMIT_KEY_PATTERN}, or `null`
 * when the key is not a context-limit key at all. Exported for the
 * network-free cap-discovery regression checks.
 */
export function contextLimitKeyRank(key: string): number | null {
  if (!CONTEXT_LIMIT_KEY_PATTERN.test(key)) {
    return null;
  }
  if (/(?:^|[._])n_ctx$/i.test(key)) {
    return CONTEXT_LIMIT_KEY_RANK_N_CTX_SERVED;
  }
  if (/(?:^|[._])n_ctx_train$/i.test(key)) {
    return CONTEXT_LIMIT_KEY_RANK_N_CTX_TRAIN;
  }
  return CONTEXT_LIMIT_KEY_RANK_STANDARD;
}

/**
 * Parse a positive integer from a value that may be a number or a string.
 * Returns null for anything non-integer, non-positive, or unparseable.
 */
export function parsePositiveInteger(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/**
 * Recursively walk an object looking for any key matching
 * {@link CONTEXT_LIMIT_KEY_PATTERN}. Returns the highest-authority positive
 * integer found, or null.
 *
 * Authority is decided by {@link contextLimitKeyRank} rather than by mere
 * source order, so a llama.cpp payload that carries both `meta.n_ctx`
 * (served) and `meta.n_ctx_train` (training) resolves to the served value
 * no matter which field the JSON happens to list first. Keys of equal rank
 * keep the historical tie-break: the first one in `Object.entries` order
 * wins, and an unparseable value never displaces a parseable one.
 */
export function findContextLimitInObject(value: unknown): number | null {
  let best: number | null = null;
  let bestRank = -1;

  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') {
      return;
    }
    if (Array.isArray(node)) {
      // Array entries are addressed by numeric index, so no key inside an
      // array can match the pattern — recurse for nested objects only.
      for (const item of node) {
        visit(item);
      }
      return;
    }

    for (const [key, nestedValue] of Object.entries(node as Record<string, unknown>)) {
      const rank = contextLimitKeyRank(key);
      if (rank !== null && rank > bestRank) {
        const parsed = parsePositiveInteger(nestedValue);
        if (parsed !== null) {
          best = parsed;
          bestRank = rank;
        }
      }

      visit(nestedValue);
    }
  };

  visit(value);
  return best;
}

/**
 * Scan free-form text (typically an Ollama `modelfile` or `parameters`
 * string) for a `num_ctx N` or `context_length N` declaration. Some
 * Ollama model cards specify the window size only in the modelfile and
 * do not surface it under `model_info.<arch>.context_length`.
 */
export function parseContextLimitFromText(value: unknown): number | null {
  if (typeof value !== 'string') {
    return null;
  }

  const patterns = [/\bnum_ctx\s+(\d+)\b/i, /\bcontext_length\s+(\d+)\b/i];

  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (!match?.[1]) {
      continue;
    }
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return null;
}

/**
 * Adapter-facing entry point: extract the model context limit from a
 * raw `LlmModelInfo` payload.
 *
 * Resolution order:
 *
 *   1. Text scan over `info.parameters` and `info.modelfile` for an
 *      explicit `num_ctx N` or `context_length N`. The Modelfile's
 *      `PARAMETER num_ctx N` line is the user's intent — for
 *      RoPE-scaled models this is the *extended* context, which is
 *      higher than the GGUF training context reported under
 *      `model_info.<arch>.context_length`. Preferring the text scan
 *      captures that intent.
 *   2. Structured object walk over `info` for the standard keys
 *      (`<arch>.context_length`, `num_ctx`, `context_window`,
 *      `max_position_embeddings`, `max_sequence_length`,
 *      `max_context_length`). This is the GGUF training context for
 *      Ollama, or whatever the provider exposes for OpenAI-compatible.
 */
export function getModelContextLimitFromInfo(info: LlmModelInfo): number | null {
  // 1. Modelfile / parameters text scan first — captures the user's
  //    intent for RoPE-scaled and other Modelfile-overridden models.
  for (const text of [info.parameters, info.modelfile]) {
    const parsed = parseContextLimitFromText(text);
    if (parsed !== null) {
      return parsed;
    }
  }

  // 2. Structured walk — the GGUF training context or whatever the
  //    provider advertises. Returns the first match.
  return findContextLimitInObject(info);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True when a `/v1/models` entry came from llama.cpp (`owned_by: "llamacpp"`).
 *
 * The OpenAI-compatible adapter moves `owned_by` into `details.parent_model`
 * when it maps the list (`fetchOpenAICompatibleModels`), so that is where a
 * real payload carries it. `model_info.owned_by` is accepted too, for a raw
 * entry that has not been through that mapping.
 */
export function isLlamaCppModelInfo(info: LlmModelInfo): boolean {
  const owner = info.details?.parent_model ?? info.model_info?.owned_by;
  return typeof owner === 'string' && owner.toLowerCase() === 'llamacpp';
}

/**
 * The window llama.cpp serves for a model, or null when it is not knowable.
 *
 * llama.cpp enforces its served window (`--ctx-size`, or what it sized itself
 * at load), NOT the entry's `context_length`, which is the GGUF training
 * value. So the only trusted source is `meta.n_ctx` on an entry that is
 * loaded. A router lists unloaded models with a `status` whose value is not
 * `loaded`; those are unknown, however the status is spelled. A plain
 * llama-server has no `status` and always has the model loaded.
 *
 * Deliberately does not fall back to the generic key walk: with no `meta.n_ctx`
 * that walk would return `context_length` or `n_ctx_train`, the trained value.
 */
export function getLlamaCppServedWindow(info: LlmModelInfo): number | null {
  const entry = info.model_info;
  if (!isRecord(entry)) {
    return null;
  }
  const status = entry.status;
  if (isRecord(status) && status.value !== 'loaded') {
    return null;
  }
  const meta = entry.meta;
  if (!isRecord(meta)) {
    return null;
  }
  return parsePositiveInteger(meta.n_ctx);
}

/**
 * Context limit for an OpenAI-compatible model. llama.cpp has its own rule
 * (see {@link getLlamaCppServedWindow}); every other server uses the generic
 * walk over the model entry.
 */
export function getOpenAICompatibleContextLimit(info: LlmModelInfo): number | null {
  if (isLlamaCppModelInfo(info)) {
    return getLlamaCppServedWindow(info);
  }
  return getModelContextLimitFromInfo(info);
}

/**
 * Error-body phrasings that disclose a model's real context cap, tried in
 * order. The first pattern that matches yields the cap.
 *
 *   1. OpenAI / vLLM:
 *      "This model's maximum context length is 16385 tokens. Please reduce
 *       the length of the messages."
 *      "This model's maximum context length is 4096 tokens, however you
 *       requested 8192 tokens (8192 in the messages, 0 in the completion)."
 *
 *   2. llama.cpp / llama-server (llama-swap, llama.cpp model manager):
 *      "request (326517 tokens) exceeds the available context size
 *       (262144 tokens), try increasing it"
 *      The bracketed count that follows "available context size" is the
 *      server's `--ctx-size` — the same `meta.n_ctx` value the proactive
 *      `/v1/models` walk now reads, so a 400 teaches the resolver the cap
 *      even when the model was unloaded at probe time.
 *
 * Anthropic is not supported; if/when an Anthropic adapter is added, extend
 * this list with the additional pattern.
 *
 * Returns null if the message does not contain a parseable positive
 * integer cap.
 */
const CONTEXT_LIMIT_ERROR_PATTERNS: RegExp[] = [
  /maximum context length is (\d+) tokens/i,
  /exceeds the available context size \((\d+) tokens\)/i,
];

export function parseContextLimitFromError(message: string): number | null {
  for (const pattern of CONTEXT_LIMIT_ERROR_PATTERNS) {
    const match = message.match(pattern);
    if (!match?.[1]) {
      continue;
    }
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return null;
}

/**
 * Context-limit messages that name NO window size, so they cannot teach a cap.
 *
 * Two phrasings are confirmed, both from Ollama Cloud and from different models
 * (CONFIRMATIONS C-005 and A-007):
 *   - `invalid params, context window exceeds limit` (`minimax-m3.1-flash`);
 *   - `prompt too long; exceeded max context length by N tokens` (`gpt-oss:20b`,
 *     seen live on 2026-11-11 with a prompt about 5% over its 131,072-token
 *     window). N is how far over the request was, NOT the size of the window;
 *   - `prompt is too long: the request exceeds the model's context window`
 *     (`gpt-6-luna` through the Airia gateway, a sub-agent's turn, seen in the
 *     owner's transcript on 2026-12-03; CONFIRMATIONS C-044). The same turn's
 *     compaction request failed with the generic `The upstream provider rejected
 *     the request as invalid`, which says nothing about length and is NOT
 *     matched here.
 *
 * NEEDS CLARIFICATION: these are the only wordings seen. The adapter logs the
 * body of every Ollama 400 (A-001); add a pattern here when a log shows another
 * one, and a case to tests/numberless-context-limit.test.mjs. A non-match
 * keeps the old behaviour: no cap learned, no retry.
 */
const NUMBERLESS_CONTEXT_LIMIT_PATTERNS: RegExp[] = [
  /invalid params,?\s*context window exceeds limit/i,
  /prompt too long;?\s*exceeded max context length/i,
  /prompt is too long:?\s*the request exceeds the model['’]?s context window/i,
];

/** True when a 400 says the request was too long, without saying how long the window is. */
export function isNumberlessContextLimitError(message: string): boolean {
  if (typeof message !== 'string' || message.length === 0) {
    return false;
  }
  return NUMBERLESS_CONTEXT_LIMIT_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * What a provider's context-limit error should do:
 *
 * - `learn`: it names the window (`parseContextLimitFromError`). Record the cap,
 *   and the request can be planned within it.
 * - `compact-only`: it says the request was too long but names no number. Compact
 *   the history once and send the turn again. Nothing is learned from it.
 * - `none`: not a context-limit error. The caller's existing handling applies.
 */
export type ContextLimitVerdict =
  | { kind: 'learn'; cap: number }
  | { kind: 'compact-only' }
  | { kind: 'none' };

export function classifyContextLimitError(message: string): ContextLimitVerdict {
  const cap = parseContextLimitFromError(message);
  if (cap !== null) {
    return { kind: 'learn', cap };
  }
  if (isNumberlessContextLimitError(message)) {
    return { kind: 'compact-only' };
  }
  return { kind: 'none' };
}

/**
 * Patterns that, when matched against a 400-style error message,
 * indicate the model rejected the request because vision/image input
 * is not supported. Conservative on purpose — a false positive would
 * silently strip image attachments from a model that actually accepts
 * them, which is the same class of bug as the OpenAI-compatible
 * vision-strip we are trying to fix. Returning `false` is the safe
 * default; the user sees a 400 in that case.
 *
 * Covers common phrasings from OpenAI, vLLM, llama.cpp-server,
 * Ollama-as-OpenAI-compatible, and similar providers. New providers
 * should add their pattern here in a 2-line diff.
 */
const VISION_UNSUPPORTED_PATTERNS: RegExp[] = [
  /image input (?:is|are) not (?:supported|allowed)/i,
  /does not support (?:image|vision|multimodal)/i,
  /vision (?:input|image) not supported/i,
  /model does not accept (?:images?|image_url)/i,
  /unsupported (?:content type|part type|message part).*image/i,
  /image_url is not supported/i,
];

/**
 * Returns true when the given error message indicates the provider
 * rejected the request because vision/image input is not supported by
 * the active model. Used by the chat route's 400 catch block to fold
 * a runtime-discovered "non-vision" signal into the vision cache (see
 * `src/services/visionCache.ts`) so the next turn strips images
 * without re-hitting the same 400.
 */
export function parseVisionUnsupportedFromError(message: string): boolean {
  if (typeof message !== 'string' || message.length === 0) {
    return false;
  }
  for (const pattern of VISION_UNSUPPORTED_PATTERNS) {
    if (pattern.test(message)) {
      return true;
    }
  }
  return false;
}

/**
 * Patterns that, when matched against a 400-style error message,
 * indicate the upstream rejected the request because a specific
 * sampling parameter is not supported by the active model. The
 * matcher additionally extracts the param name from the message so
 * the caller can be precise about which entry to mark unsupported.
 *
 * Conservative on purpose — a false positive would silently strip a
 * sampling knob the model actually accepts, which is the same class
 * of bug as the openai-compatible vision-strip the existing code is
 * designed to prevent. Returning `null` is the safe default; the user
 * sees a 400 in that case.
 *
 * Covers common phrasings from OpenAI, OpenRouter, vLLM, llama.cpp-
 * server, and similar providers. The matched param name is the exact
 * token the upstream named in the message (e.g. `"temperature"`); it
 * is the caller's responsibility to map it onto a known
 * {@link SamplingParamName} entry. New providers should add their
 * pattern here in a 2-line diff.
 */
const UNSUPPORTED_PARAM_PATTERNS: RegExp[] = [
  // "temperature is not supported", "'temperature' is not supported"
  /\b["'`]?([_a-z]\w*)["'`]?\s+is\s+not\s+supported\b/i,
  // "does not accept temperature", "does not support 'temperature'"
  /\bdoes not (?:accept|support)\s+["'`]?([_a-z]\w*)["'`]?\b/i,
  // "unsupported parameter: temperature", "unsupported parameter: 'temperature'"
  /\bunsupported (?:parameter|value|field|argument)s?\s*[:=]\s*["'`]?([_a-z]\w*)["'`]?\b/i,
  // "unknown parameter 'temperature'"
  /\bunknown (?:parameter|field|argument)s?\s*[:=]?\s*["'`]?([_a-z]\w*)["'`]?/i,
  // "value not supported for parameter `temperature`"
  /\bvalue not supported for parameter\s+["'`]?([_a-z]\w*)["'`]?/i,
  // "Unrecognized request argument supplied: temperature"
  /\bunrecognized (?:request )?arguments? supplied\s*[:=]?\s*["'`]?([_a-z]\w*)["'`]?/i,
];

/**
 * Returns the sampling-parameter name when the given error message
 * indicates the upstream rejected the request because that parameter
 * is not supported by the active model. The name is the exact token
 * the upstream named; the caller maps it onto a known
 * {@link SamplingParamName} entry before calling
 * `recordDiscoveredUnsupportedParam`.
 *
 * Returns `null` when the message does not contain a parseable
 * unsupported-parameter signal — same conservative default as
 * {@link parseVisionUnsupportedFromError}.
 */
export function parseUnsupportedParamFromError(message: string): string | null {
  if (typeof message !== 'string' || message.length === 0) {
    return null;
  }
  for (const pattern of UNSUPPORTED_PARAM_PATTERNS) {
    const match = message.match(pattern);
    const candidate = match?.[1];
    if (typeof candidate === 'string' && candidate.length > 0) {
      return candidate;
    }
  }
  return null;
}
