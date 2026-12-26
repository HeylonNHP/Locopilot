/**
 * Swappable dictation (speech-to-text) provider contract.
 *
 * The UI never talks to a specific speech engine. It creates a provider from
 * the registry (`src/services/dictation/registry.ts`) and drives it through
 * this interface, so a future engine — a local whisper.cpp server, an Ollama
 * audio model, or a cloud API — only needs to implement `DictationProvider`
 * and register a factory. No changes to `ChatInput` or `useDictation` are
 * required to add one.
 *
 * The first implementation is `web-speech-local`: browser Web Speech API with
 * `processLocally = true`, which guarantees on-device recognition and never
 * falls back to cloud.
 */

/** Identifier stored in `config.json` under `dictation.provider`. */
export type DictationProviderId = 'web-speech-local' | 'browser-whisper' | 'none';

/** Settings for the dictation feature, persisted in the `dictation` config block. */
export interface DictationConfig {
  /** Which registered provider to use. Defaults to `web-speech-local`. */
  provider?: DictationProviderId;
  /**
   * BCP 47 language tag for recognition (e.g. `en-AU`). Defaults to `en-US`.
   * The browser may need a matching on-device language pack for this tag.
   */
  language?: string;
  /** Master switch. Off by default until the user opts in via Settings. */
  enabled?: boolean;
  /** Names and terms the Whisper engine should expect. */
  vocabulary?: string;
  /** Minutes without dictation before Whisper frees the GPU; 0 keeps it loaded. */
  unloadMinutes?: number;
}

/** The settings an engine reads while it runs. */
export interface DictationSettings {
  vocabulary: string;
  unloadMinutes: number;
}

/** The lifecycle state of a dictation provider, shown to the user in plain English. */
export type DictationStatus =
  | 'unsupported'
  | 'needs-install'
  | 'downloading'
  | 'ready'
  | 'listening'
  | 'processing'
  /** Recording has stopped and the text is still to come. */
  | 'transcribing'
  | 'error';

export interface DictationStatusInfo {
  status: DictationStatus;
  /** Human-readable explanation, safe to display directly. Never an error code. */
  message?: string;
}

/** Callbacks a provider uses to deliver text and status to the UI. */
export interface DictationHandlers {
  /** In-progress text, shown as a preview and NOT inserted into the composer. */
  onInterim: (text: string) => void;
  /** Final committed text, inserted at the caret in the composer. */
  onFinal: (text: string) => void;
  /** Status transitions, including errors and capability failures. */
  onStatus: (info: DictationStatusInfo) => void;
}

/**
 * One dictation engine. Methods are deliberately independent of React and of
 * the composer so a provider can be unit-tested with a fake browser API.
 */
export interface DictationProvider {
  readonly id: DictationProviderId;
  /** True when text can still arrive after `stop()`, so sending must wait. */
  readonly finalisesAfterStop?: boolean;
  /**
   * Check capability and install anything required (e.g. an on-device language
   * pack). Must be called from a user gesture when it may start a download.
   * Resolves `true` when `start()` can be called; `false` otherwise, with the
   * reason reported through `handlers.onStatus`.
   */
  prepare(lang: string): Promise<boolean>;
  /** Begin dictation. Only call after `prepare()` resolved `true`. */
  start(lang: string): void;
  /** Stop dictation and finalize any pending text. */
  stop(): void;
  /** Cancel dictation and discard any pending text. */
  abort(): void;
  /** Release all resources; called on unmount. */
  dispose(): void;
}

/** Factory used by the registry. Receives the handlers once at construction. */
export type DictationProviderFactory = (
  handlers: DictationHandlers,
  getSettings: () => DictationSettings
) => DictationProvider;
