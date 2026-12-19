import { encoding_for_model, get_encoding, init } from '@dqbd/tiktoken/init';

import { APPROX_CHARS_PER_TOKEN, IMAGE_TOKEN_ESTIMATE } from '@/constants';
// The ALIAS, not './tokenCalibration': the calibration cache is module state,
// and the test runner (tsx) resolves an extension-less relative import and the
// alias to two DIFFERENT module instances — which would silently split the
// cache in two and make the calibration a no-op under test. One specifier
// form everywhere means one instance everywhere.
import { applyTokenCalibration, type TokenCalibrationClass } from '@/services/tokenCalibration';

import { applyPruning } from './historyPruning';
import { type ChatMessage } from './llm';
import { stripSpecialTokens } from './textUtils';

interface TiktokenLike {
  encode(text: string): Uint32Array | number[];
  estimateTokens?: (text: string) => number;
}

// Fallback approximate encoder when the real tiktoken WASM fails to load.
// Uses a rough heuristic of ~4 characters per token (typical for GPT-like tokenizers).
function estimateHeuristicTextTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / APPROX_CHARS_PER_TOKEN));
}

const fallbackEncoder: TiktokenLike = {
  encode(text: string): number[] {
    const estimated = estimateHeuristicTextTokens(text);
    // Pre-allocate an array of `estimated` slots, each representing a token.
    // Using Array.from avoids the unicorn/no-new-array lint warning while
    // preserving the original behavior: a sparse/empty array would change
    // the array's length semantics, so we keep the fill value of 0.
    return Array.from({ length: estimated }, () => 0);
  },
  estimateTokens(text: string): number {
    return estimateHeuristicTextTokens(text);
  },
};

let wasmReady = false;

async function initializeWasm(): Promise<void> {
  if (wasmReady) return;

  await init(async (imports) => {
    if (typeof globalThis.window === 'undefined') {
      // Server: load WASM directly from node_modules. We use dynamic imports so
      // this code path does not pull Node.js built-ins into any client bundle.
      const { readFileSync } = await import('node:fs');
      const { fileURLToPath } = await import('node:url');
      // Resolve relative to this module so the path is statically scoped to
      // node_modules and Turbopack's NFT trace does not mark the whole project.
      const wasmUrl = new URL(
        '../../node_modules/@dqbd/tiktoken/tiktoken_bg.wasm',
        import.meta.url
      );
      const wasmPath = fileURLToPath(wasmUrl);
      const bytes = readFileSync(wasmPath);
      return WebAssembly.instantiate(bytes, imports);
    }

    // Client: fetch the WASM file copied to the public directory by the
    // postinstall/prebuild script (scripts/copy-wasm.mjs).
    const response = await fetch('/wasm/tiktoken_bg.wasm');
    const bytes = await response.arrayBuffer();
    return WebAssembly.instantiate(bytes, imports);
  });

  wasmReady = true;
}

// Initialize at module load. Any import of this module will await this before
// the exported functions can be called, so the public API stays synchronous.
await initializeWasm().catch((err) => {
  console.error('Failed to initialize tiktoken WASM; using heuristic fallback:', err);
});

// Cache of one encoder per model name. The previous design cached a
// SINGLE encoder in module-level mutable state and reassigned it on
// every `getEncoder(model)` call — that meant two concurrent chat
// routes encoding for two different models would race on the global
// and produce wildly-wrong (and nondeterministic, since tiktoken's
// WASM state is not safe to interleave) token counts. The persisted
// `last_total_tokens` and the auto-compaction trigger both rely on
// these counts, so a wrong value here was a silent data-integrity
// bug. We now keep one encoder per model so concurrent calls for
// different models return the right encoder without clobbering each
// other. A request for the same model still hits the cache.
const encoderCache: Map<string, TiktokenLike> = new Map();

function getEncoder(model: string): TiktokenLike {
  const cached = encoderCache.get(model);
  if (cached) {
    return cached;
  }

  if (!wasmReady) {
    encoderCache.set(model, fallbackEncoder);
    return fallbackEncoder;
  }

  let resolved: TiktokenLike;
  try {
    resolved = encoding_for_model(model as never) as TiktokenLike;
  } catch {
    // Model doesn't have a known encoding — fall back to cl100k_base
    // (the closest stable baseline for unknown GPT-like models). The
    // per-model cache stores the fallback keyed on the model name so
    // a single failed model probe doesn't penalise every other model
    // going through the same encoder.
    try {
      resolved = get_encoding('cl100k_base') as TiktokenLike;
    } catch {
      resolved = fallbackEncoder;
    }
  }
  encoderCache.set(model, resolved);
  return resolved;
}

function countTextTokensWithEncoder(text: string, activeEncoder: TiktokenLike): number {
  const cleanedText = stripSpecialTokens(text);
  if (!cleanedText) return 0;
  if (typeof activeEncoder.estimateTokens === 'function') {
    return activeEncoder.estimateTokens(cleanedText);
  }
  return activeEncoder.encode(cleanedText).length;
}

function countMessageTokensWithEncoder(stored: ChatMessage, activeEncoder: TiktokenLike): number {
  // Counted as it is SENT: every count goes through here.
  const message = applyPruning(stored);
  let total = 4;
  total += countTextTokensWithEncoder(message.role, activeEncoder);
  total += countTextTokensWithEncoder(message.content ?? '', activeEncoder);
  total += countTextTokensWithEncoder(message.thinking ?? '', activeEncoder);

  if (message.tool_calls && message.tool_calls.length > 0) {
    for (const toolCall of message.tool_calls) {
      total += countTextTokensWithEncoder(toolCall.function?.name ?? '', activeEncoder);
      total += countTextTokensWithEncoder(
        JSON.stringify(toolCall.function?.arguments ?? {}),
        activeEncoder
      );
    }
  }

  if (message.images && message.images.length > 0) {
    total += message.images.length * IMAGE_TOKEN_ESTIMATE;
  }

  return total;
}

/**
 * The RAW token count of a text — what the tokenizer says, with NO calibration
 * applied.
 *
 * WHY a raw variant exists: `countTextTokens` is calibrated, and the
 * calibration factor is per MODEL and empirical. A few callers need the
 * tokenizer's own number rather than the app's belief about what the request
 * will cost:
 *
 *   - the t/s meter (`src/services/tokenThroughput.ts`), which counts the
 *     tokens a stream produced and must not report a scaled rate;
 *   - the calibration sampler itself, which compares what we counted with
 *     what the provider counted and therefore has to compare the RAW numbers.
 *
 * @param text  - the text to measure.
 * @param model - the model whose encoder measures it.
 */
export function countRawTextTokens(text: string, model: string): number {
  const activeEncoder = getEncoder(model);
  return countTextTokensWithEncoder(text, activeEncoder);
}

/**
 * The RAW token count of a text.
 *
 * STAYS RAW ON PURPOSE: this is the text-level measurement, and the t/s meter
 * divides it by a duration to report a generation speed. A calibrated count
 * would report a rate scaled by the model's calibration factor — a number
 * that is not a rate at all.
 *
 * It is ALSO the wrong unit for a BUDGET comparison: the budget is a number of
 * provider tokens, and this count is in tokenizer tokens. Every measurement
 * that is compared against a token budget must use
 * {@link countCalibratedTextTokens} (or a calibrated message count) instead,
 * or the two sides of the comparison are in different units — which is how a
 * 1.4× calibration factor turned a 0.6×window budget into a 40 % over-send.
 */
export function countTextTokens(text: string, model: string): number {
  return countRawTextTokens(text, model);
}

/**
 * The CALIBRATED token count of a text.
 *
 * `Math.round(raw × factor(model, requestClass))`, where the factor comes from
 * the calibration (`src/services/tokenCalibration.ts`). With a cold model the
 * factor is 1, so this is exactly what the tokenizer said.
 *
 * THIS is the count to use whenever a text measurement is compared against a
 * TOKEN BUDGET: the budget is denominated in provider tokens, and the raw
 * count is not.
 *
 * @param text         - the text to measure.
 * @param model        - the model whose encoder measures it.
 * @param requestClass - the shape of the request the text goes into; defaults
 *                       to `chat`. The factor is per (provider, model, class),
 *                       because the provider's per-message framing belongs to
 *                       the request's shape.
 * @returns {number} the calibrated token count.
 */
export function countCalibratedTextTokens(
  text: string,
  model: string,
  requestClass: TokenCalibrationClass = 'chat'
): number {
  return applyTokenCalibration(model, countRawTextTokens(text, model), requestClass);
}

/**
 * The RAW token count of one message — no calibration applied.
 *
 * @param message - the message to measure.
 * @param model   - the model whose encoder measures it.
 */
export function countRawMessageTokens(message: ChatMessage, model: string): number {
  const activeEncoder = getEncoder(model);
  return countMessageTokensWithEncoder(message, activeEncoder);
}

/**
 * The RAW token count of a message list — no calibration applied.
 *
 * This is what the calibration sampler compares against the provider's own
 * prompt count: the numerator and the denominator of the ratio have to be
 * the SAME measurement, or the ratio measures nothing.
 *
 * @param messages - the messages to measure.
 * @param model    - the model whose encoder measures them.
 */
export function countRawMessagesTokens(messages: ChatMessage[], model: string): number {
  const activeEncoder = getEncoder(model);
  let total = 0;

  for (const message of messages) {
    total += countMessageTokensWithEncoder(message, activeEncoder);
  }

  return messages.length > 0 ? total + 2 : 0;
}

/**
 * The CALIBRATED token count of one message.
 *
 * `Math.round(raw × factor(model, requestClass))`, where the factor comes from
 * the per-model calibration (`src/services/tokenCalibration.ts`). With a cold
 * model the factor is 1, so this is exactly what the tokenizer said.
 *
 * @param message      - the message to measure.
 * @param model        - the model whose encoder measures it.
 * @param requestClass - the shape of the request the message goes into;
 *                       defaults to `chat`.
 * @returns {number} the calibrated token count.
 */
export function countMessageTokens(
  message: ChatMessage,
  model: string,
  requestClass: TokenCalibrationClass = 'chat'
): number {
  return applyTokenCalibration(model, countRawMessageTokens(message, model), requestClass);
}

/**
 * The CALIBRATED token count of a message list.
 *
 * `Math.round(raw × factor(model, requestClass))`, where the factor comes from
 * the per-model calibration (`src/services/tokenCalibration.ts`). With a cold
 * model the factor is 1, so this is exactly what the tokenizer said.
 *
 * @param messages     - the messages to measure.
 * @param model        - the model whose encoder measures them.
 * @param requestClass - the shape of the request the messages go into;
 *                       defaults to `chat`.
 * @returns {number} the calibrated token count.
 */
export function countMessagesTokens(
  messages: ChatMessage[],
  model: string,
  requestClass: TokenCalibrationClass = 'chat'
): number {
  return applyTokenCalibration(model, countRawMessagesTokens(messages, model), requestClass);
}
