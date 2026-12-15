/**
 * Which reasoning-effort levels a model takes, and what the dropdowns offer.
 *
 * Providers publish this in different shapes (all read live on 2026-12-13):
 *   - Ollama `/api/show`: `thinking.values`, strings and booleans
 *   - llama.cpp `/props`: `chat_template_caps.reasoning_effort_levels`
 *   - OpenRouter `/v1/models`: `reasoning.supported_efforts` and `.mandatory`
 *   - NVIDIA: nothing
 * Every parser returns `undefined` for "no list", and the dropdowns then show
 * the placeholder: the full list, as they did before levels were discovered.
 *
 * The browser and the server both use this module, so it must not import
 * anything that pulls in the adapters.
 */
import {
  isReasoningEffort,
  type LlmProvider,
  REASONING_EFFORT_LABELS,
  REASONING_EFFORTS,
  type ReasoningEffort,
} from '@/types/chatConfig';

export interface ReasoningLevels {
  /** The levels that reason, in no particular order. Never `off` or `none`. */
  efforts: ReasoningEffort[];
  /** Whether reasoning can be switched off (`none`). */
  canDisable: boolean;
}

export interface ReasoningEffortOption {
  value: ReasoningEffort;
  label: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function reasoningEfforts(values: unknown[]): ReasoningEffort[] {
  return values.filter(
    (value): value is ReasoningEffort =>
      isReasoningEffort(value) && value !== 'default' && value !== 'off' && value !== 'none'
  );
}

/** A list that names no level (only on/off) is no list at all. */
function levelsOrNone(values: unknown[], canDisable: boolean): ReasoningLevels | undefined {
  const efforts = reasoningEfforts(values);
  return efforts.length > 0 ? { efforts, canDisable } : undefined;
}

/** Ollama's `thinking` object from `/api/show`. */
export function levelsFromOllamaThinking(thinking: unknown): ReasoningLevels | undefined {
  const values = asRecord(thinking)?.values;
  return Array.isArray(values) ? levelsOrNone(values, values.includes(false)) : undefined;
}

/**
 * llama.cpp's `chat_template_caps` from `/props`. The list never names an "off"
 * level, but `none` was accepted by a template that omits it, so it stays.
 */
export function levelsFromLlamaCppCaps(caps: unknown): ReasoningLevels | undefined {
  const values = asRecord(caps)?.reasoning_effort_levels;
  return Array.isArray(values) ? levelsOrNone(values, true) : undefined;
}

/** OpenRouter's `reasoning` object on a `/v1/models` entry. */
export function levelsFromOpenRouterReasoning(reasoning: unknown): ReasoningLevels | undefined {
  const record = asRecord(reasoning);
  const values = record?.supported_efforts;
  return Array.isArray(values) ? levelsOrNone(values, record?.mandatory !== true) : undefined;
}

/**
 * `none` is a second spelling of `off` that saved settings may still hold. It
 * is not offered, and is shown as Off.
 */
export function displayedEffort(effort: ReasoningEffort): ReasoningEffort {
  return effort === 'none' ? 'off' : effort;
}

/** What a dropdown shows when the model's levels are not known. */
export function placeholderEfforts(provider: LlmProvider | undefined): ReasoningEffort[] {
  // Few Ollama models list `xhigh`, so it is not guessed at.
  return REASONING_EFFORTS.filter(
    (effort) => effort !== 'none' && (provider !== 'ollama' || effort !== 'xhigh')
  );
}

/**
 * The options for one dropdown. A model that cannot switch reasoning off is
 * not offered `off`. The selected level is always among them: a
 * `<select>` whose value has no option shows another one.
 */
export function reasoningEffortOptions({
  levels,
  provider,
  selected,
}: {
  levels: ReasoningLevels | undefined;
  provider: LlmProvider | undefined;
  selected: ReasoningEffort;
}): ReasoningEffortOption[] {
  const shown = displayedEffort(selected);
  // `default` is always offered: it sends no level, so every model accepts it.
  const offered = new Set<ReasoningEffort>([
    'default',
    ...(levels
      ? [...(levels.canDisable ? (['off'] as const) : []), ...levels.efforts]
      : placeholderEfforts(provider)),
  ]);
  return REASONING_EFFORTS.filter((effort) => offered.has(effort) || effort === shown).map(
    (value) => ({
      value,
      label:
        levels && !offered.has(value)
          ? `${REASONING_EFFORT_LABELS[value]} (not supported by this model)`
          : REASONING_EFFORT_LABELS[value],
    })
  );
}
