/**
 * Import-free defaults and guards for the `dictation` config block.
 *
 * Kept dependency-free (type imports only) so the config validator, the
 * defaults builder, the server store and the browser all share one copy of the
 * valid provider ids and default values — the same pattern as
 * `src/services/searchEngineCatalog.ts`.
 */

import type { DictationConfig, DictationProviderId } from '@/types/dictation';

/** All provider ids the config validator accepts. Add a new engine here. */
export const DICTATION_PROVIDER_IDS: readonly DictationProviderId[] = [
  'web-speech-local',
  'browser-whisper',
  'none',
];

export const DEFAULT_DICTATION_VOCABULARY =
  'Locopilot, Ollama, numCtx, sub-agent, SQLite, TypeScript, WebGPU, ChatInput, compaction, config.json, Jest, Next.js.';
export const MAX_DICTATION_VOCABULARY_CHARS = 1000;
export const DEFAULT_DICTATION_UNLOAD_MINUTES = 10;
export const MAX_DICTATION_UNLOAD_MINUTES = 1440;

export function isDictationUnloadMinutes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_DICTATION_UNLOAD_MINUTES
  );
}

/** Default provider: browser Web Speech API forced to on-device recognition. */
export const DEFAULT_DICTATION_PROVIDER: DictationProviderId = 'web-speech-local';

/** Default recognition language (BCP 47). */
export const DEFAULT_DICTATION_LANGUAGE = 'en-US';

/** Canonical dictation defaults object. */
export const DEFAULT_DICTATION_CONFIG: Required<DictationConfig> = {
  provider: DEFAULT_DICTATION_PROVIDER,
  language: DEFAULT_DICTATION_LANGUAGE,
  enabled: false,
  vocabulary: DEFAULT_DICTATION_VOCABULARY,
  unloadMinutes: DEFAULT_DICTATION_UNLOAD_MINUTES,
};

export function isDictationProviderId(value: unknown): value is DictationProviderId {
  return typeof value === 'string' && (DICTATION_PROVIDER_IDS as readonly string[]).includes(value);
}

/** True for a plain object whose keys are all recognised dictation settings. */
export function isDictationConfig(value: unknown): value is DictationConfig {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const allowed = new Set(['provider', 'language', 'enabled', 'vocabulary', 'unloadMinutes']);
  return keys.every((k) => allowed.has(k));
}

/** Fill missing fields from the defaults, without trusting a hand-edited config. */
export function resolveDictationConfig(value: unknown): Required<DictationConfig> {
  if (!isDictationConfig(value)) return { ...DEFAULT_DICTATION_CONFIG };
  return {
    provider: isDictationProviderId(value.provider) ? value.provider : DEFAULT_DICTATION_PROVIDER,
    language:
      typeof value.language === 'string' && value.language.trim().length > 0
        ? value.language.trim()
        : DEFAULT_DICTATION_LANGUAGE,
    enabled: typeof value.enabled === 'boolean' ? value.enabled : DEFAULT_DICTATION_CONFIG.enabled,
    vocabulary:
      typeof value.vocabulary === 'string'
        ? value.vocabulary.slice(0, MAX_DICTATION_VOCABULARY_CHARS)
        : DEFAULT_DICTATION_VOCABULARY,
    unloadMinutes: isDictationUnloadMinutes(value.unloadMinutes)
      ? value.unloadMinutes
      : DEFAULT_DICTATION_UNLOAD_MINUTES,
  };
}
