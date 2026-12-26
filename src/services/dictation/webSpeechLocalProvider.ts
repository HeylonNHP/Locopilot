/**
 * On-device browser Web Speech dictation provider.
 *
 * Uses `SpeechRecognition` with `processLocally = true` so audio and transcript
 * never leave the device. This is enforced by a capability gate: a browser
 * that cannot guarantee on-device recognition (Safari, Chrome Android, older
 * Chromium, Chromium forks without SODA) is reported as `unsupported` and
 * `start()` is never called — there is NO fallback to cloud recognition.
 *
 * All browser interaction goes through the injected `SpeechRecognitionConstructor`
 * so the state machine can be unit-tested with a fake in Jest (no DOM needed).
 */

import type { DictationHandlers, DictationProvider, DictationStatusInfo } from '@/types/dictation';

/** How long to wait before restarting a session that ended on its own. */
const RESTART_DELAY_MS = 300;

/** Give up after this many consecutive auto-end sessions produced no final text. */
const MAX_EMPTY_RESTARTS = 5;

/** Only `no-speech` and unexpected `aborted` are worth restarting. */
const RETRYABLE_ERRORS: ReadonlySet<SpeechRecognitionErrorCode> = new Set(['no-speech', 'aborted']);

function friendlyError(code: SpeechRecognitionErrorCode): string {
  switch (code) {
    case 'not-allowed': {
      return 'Microphone permission was denied. Allow microphone access for this site and try again.';
    }
    case 'service-not-allowed': {
      return 'On-device speech recognition is not available. Check the browser language pack or Live Caption settings.';
    }
    case 'language-not-supported': {
      return 'This browser has no on-device speech model for the selected language. Try en-US in Settings > Dictation.';
    }
    case 'audio-capture': {
      return 'No microphone was found or it could not be used.';
    }
    case 'network': {
      return 'On-device recognition failed unexpectedly. Check your browser setup and try again.';
    }
    case 'phrases-not-supported':
    case 'bad-grammar': {
      return 'This browser could not run the requested recognition options.';
    }
    case 'no-speech': {
      return 'No speech was detected.';
    }
    case 'aborted': {
      return 'Dictation was cancelled.';
    }
    default: {
      return 'Dictation could not start.';
    }
  }
}

/** Read the constructor lazily, so this module is safe to import during SSR. */
export function getSpeechRecognitionCtor(): SpeechRecognitionConstructor | undefined {
  if (typeof globalThis.window === 'undefined') return undefined;
  return globalThis.window.SpeechRecognition ?? globalThis.window.webkitSpeechRecognition;
}

/** True only when the browser exposes the full on-device capability trio. */
export function supportsOnDeviceSpeech(
  ctor: SpeechRecognitionConstructor | undefined
): ctor is SpeechRecognitionConstructor {
  return (
    ctor !== undefined &&
    'processLocally' in ctor.prototype &&
    typeof ctor.available === 'function' &&
    typeof ctor.install === 'function'
  );
}

export interface WebSpeechLocalProviderOptions {
  /** Injectable constructor for tests; defaults to the live browser constructor. */
  ctor?: SpeechRecognitionConstructor;
  /** Injectable timer for tests; defaults to globalThis.setTimeout / clearTimeout. */
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
}

export function createWebSpeechLocalProvider(
  handlers: DictationHandlers,
  options: WebSpeechLocalProviderOptions = {}
): DictationProvider {
  const resolveCtor = (): SpeechRecognitionConstructor | undefined =>
    options.ctor ?? getSpeechRecognitionCtor();
  const schedule = options.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancel =
    options.clearTimeout ?? ((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));

  let recognition: SpeechRecognition | null = null;
  let shouldListen = false;
  let disposed = false;
  let lastError: SpeechRecognitionErrorCode | null = null;
  let consecutiveEmptyRestarts = 0;
  let committedIndex = 0;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  /** A session was asked to start and has not ended yet. */
  let active = false;
  /** The browser has confirmed (with `start`) that the session is running. */
  let started = false;
  /** `stop()` was called and the session's last results may still be coming. */
  let stopping = false;
  /** Language to start with once the stopping session has ended. */
  let queuedLang: string | null = null;

  const report = (info: DictationStatusInfo) => handlers.onStatus(info);

  const clearRestartTimer = () => {
    if (restartTimer !== null) {
      cancel(restartTimer);
      restartTimer = null;
    }
  };

  const detach = () => {
    if (!recognition) return;
    recognition.onstart = null;
    recognition.onresult = null;
    recognition.removeEventListener('error', onError);
    recognition.onend = null;
    recognition = null;
  };

  const onResult = (event: SpeechRecognitionEvent) => {
    // Some engines re-emit from index 0; guard with `committedIndex` so a
    // final chunk is never appended twice.
    const from = Math.max(event.resultIndex, committedIndex);
    let finalChunk = '';
    let interimChunk = '';
    for (let i = from; i < event.results.length; i++) {
      const result = event.results[i];
      if (!result) continue;
      const transcript = result[0]?.transcript ?? '';
      if (result.isFinal) {
        finalChunk += (finalChunk && !finalChunk.endsWith(' ') ? ' ' : '') + transcript;
        committedIndex = i + 1;
      } else {
        interimChunk += transcript;
      }
    }
    if (finalChunk) handlers.onFinal(finalChunk);
    handlers.onInterim(interimChunk);
  };

  const onStart = () => {
    started = true;
    if (shouldListen && !stopping) report({ status: 'listening' });
  };

  const onError = (event: SpeechRecognitionErrorEvent) => {
    // An error from a session being replaced must not cancel the queued one.
    if (stopping && queuedLang !== null) return;
    const code = event.error;
    lastError = code;
    if (!RETRYABLE_ERRORS.has(code)) {
      shouldListen = false;
      report({ status: 'error', message: friendlyError(code) });
    }
  };

  const onEnd = () => {
    handlers.onInterim('');
    clearRestartTimer();
    // Result indexes start again at 0 in the next session.
    const hadFinal = committedIndex > 0;
    committedIndex = 0;
    active = false;
    started = false;
    stopping = false;
    if (queuedLang !== null && !disposed) {
      const lang = queuedLang;
      queuedLang = null;
      beginSession(lang);
      return;
    }
    if (lastError !== null && !RETRYABLE_ERRORS.has(lastError)) {
      // Terminal error already reported in `onError`. Do not overwrite it.
      return;
    }
    if (!shouldListen || disposed) {
      shouldListen = false;
      if (lastError === null) report({ status: 'ready' });
      return;
    }
    consecutiveEmptyRestarts = hadFinal ? 0 : consecutiveEmptyRestarts + 1;
    if (consecutiveEmptyRestarts > MAX_EMPTY_RESTARTS) {
      shouldListen = false;
      report({
        status: 'error',
        message: 'No speech was picked up. Try speaking closer to the microphone.',
      });
      return;
    }
    lastError = null;
    restartTimer = schedule(() => {
      restartTimer = null;
      if (!shouldListen || disposed || !recognition) return;
      try {
        active = true;
        recognition.start();
      } catch {
        active = false;
        shouldListen = false;
        report({ status: 'error', message: 'Dictation could not restart.' });
      }
    }, RESTART_DELAY_MS);
  };

  const createRecognition = (
    ctor: SpeechRecognitionConstructor,
    lang: string
  ): SpeechRecognition => {
    const rec = new ctor();
    rec.lang = lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    // Set before start(); never assign false — that would permit cloud routing.
    rec.processLocally = true;
    rec.onstart = onStart;
    rec.onresult = onResult;
    rec.addEventListener('error', onError);
    rec.onend = onEnd;
    return rec;
  };

  /** Replace any earlier session with a new one; `shouldListen` is already set. */
  const beginSession = (lang: string): void => {
    const ctor = resolveCtor();
    if (!supportsOnDeviceSpeech(ctor)) return;
    detach();
    lastError = null;
    consecutiveEmptyRestarts = 0;
    committedIndex = 0;
    started = false;
    stopping = false;
    try {
      recognition = createRecognition(ctor, lang);
      active = true;
      recognition.start();
    } catch {
      active = false;
      shouldListen = false;
      report({ status: 'error', message: 'Dictation could not start.' });
    }
  };

  return {
    id: 'web-speech-local',

    async prepare(lang: string): Promise<boolean> {
      const ctor = resolveCtor();
      if (!supportsOnDeviceSpeech(ctor)) {
        report({
          status: 'unsupported',
          message:
            'On-device dictation needs Chrome/Edge 139+, Firefox 160+, or Opera 123+ on desktop. Your browser cannot guarantee local-only recognition.',
        });
        return false;
      }
      const opts: SpeechRecognitionOptions = { langs: [lang], processLocally: true };
      try {
        let availability = await ctor.available(opts);
        if (availability === 'downloadable' || availability === 'downloading') {
          // `install()` must run in a user gesture if it starts a download, and
          // always pass processLocally: true (Chrome otherwise installs nothing).
          report({ status: 'downloading', message: 'Downloading the on-device speech model…' });
          const installed = await ctor.install({ ...opts, processLocally: true });
          if (!installed) {
            report({
              status: 'error',
              message: 'The on-device speech model could not be installed.',
            });
            return false;
          }
          availability = await ctor.available(opts);
        }
        if (availability === 'available') {
          report({ status: 'ready' });
          return true;
        }
        if (availability === 'downloading') {
          report({
            status: 'downloading',
            message: 'The on-device speech model is still downloading. Try again shortly.',
          });
          return false;
        }
        // `available()` returned 'unavailable'. With processLocally: true this
        // means the browser has no usable on-device model for this language —
        // either its SODA/language pack is missing (common on Chrome Linux,
        // where Live Caption is off) or the browser has no local backend at all.
        // Never fall back to cloud; give the user concrete next steps instead.
        report({
          status: 'unsupported',
          message:
            `No on-device speech model is available for ${lang} in this browser. ` +
            'Try en-US, enable Live Caption in Chrome (Settings > Accessibility > Captions) and check chrome://components for SODA, ' +
            'or use Firefox 160+ / a local speech server. No audio is sent to a cloud service.',
        });
        return false;
      } catch (err) {
        report({
          status: 'error',
          message:
            err instanceof Error
              ? `Could not set up on-device dictation: ${err.message}`
              : 'Could not set up on-device dictation.',
        });
        return false;
      }
    },

    start(lang: string): void {
      if (disposed) return;
      const ctor = resolveCtor();
      if (!supportsOnDeviceSpeech(ctor)) {
        report({
          status: 'unsupported',
          message: 'Your browser cannot guarantee on-device dictation.',
        });
        return;
      }
      clearRestartTimer();
      shouldListen = true;
      // Not 'listening' until the browser says so: a permission prompt may be open.
      report({ status: 'processing', message: 'Starting the microphone…' });
      if (stopping) {
        // Replacing the old session now would lose its last words.
        queuedLang = lang;
        return;
      }
      beginSession(lang);
    },

    stop(): void {
      // Set the flag BEFORE stop() so `onend` doesn't immediately restart.
      shouldListen = false;
      queuedLang = null;
      clearRestartTimer();
      if (active && !started && !stopping) {
        // Nothing has been heard yet, so there is nothing to finalise.
        recognition?.abort();
        return;
      }
      stopping = active;
      recognition?.stop();
    },

    abort(): void {
      shouldListen = false;
      queuedLang = null;
      stopping = false;
      clearRestartTimer();
      recognition?.abort();
      handlers.onInterim('');
    },

    dispose(): void {
      disposed = true;
      shouldListen = false;
      queuedLang = null;
      clearRestartTimer();
      recognition?.abort();
      detach();
    },
  };
}
