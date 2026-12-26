/**
 * Registry of dictation providers (Strategy pattern).
 *
 * To add another engine (e.g. a local whisper.cpp server, an Ollama audio
 * model, or a cloud API), implement `DictationProvider` in a sibling module,
 * add its id to `DICTATION_PROVIDER_IDS` in `defaults.ts`, and register a
 * factory here. Nothing in `ChatInput` or `useDictation` needs to change.
 */

import type {
  DictationHandlers,
  DictationProvider,
  DictationProviderFactory,
  DictationProviderId,
  DictationSettings,
} from '@/types/dictation';

import { createBrowserWhisperProvider } from './browserWhisperProvider';
import { DEFAULT_DICTATION_CONFIG } from './defaults';
import { createWebSpeechLocalProvider } from './webSpeechLocalProvider';

const FACTORIES: Record<DictationProviderId, DictationProviderFactory> = {
  'web-speech-local': (handlers) => createWebSpeechLocalProvider(handlers),
  'browser-whisper': (handlers, getSettings) =>
    createBrowserWhisperProvider(handlers, { getSettings }),
  none: () => createNoopProvider(),
};

/** Create a provider by id. Unknown ids fall back to `none` (no dictation). */
export function createDictationProvider(
  id: DictationProviderId,
  handlers: DictationHandlers,
  getSettings: () => DictationSettings = () => DEFAULT_DICTATION_CONFIG
): DictationProvider {
  const factory = FACTORIES[id] ?? FACTORIES.none;
  return factory(handlers, getSettings);
}

function createNoopProvider(): DictationProvider {
  return {
    id: 'none',
    async prepare() {
      return false;
    },
    start() {},
    stop() {},
    abort() {},
    dispose() {},
  };
}
