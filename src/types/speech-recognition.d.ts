/**
 * Minimal TypeScript 5.9 declarations for the on-device Web Speech API.
 *
 * TypeScript 5.9's `lib.dom.d.ts` defines only `SpeechRecognitionAlternative`,
 * `SpeechRecognitionResult` and `SpeechRecognitionResultList`; it has no
 * `SpeechRecognition` constructor, `processLocally`, or static `available()` /
 * `install()`. Those arrived in TypeScript 6.0. This file is self-contained so
 * no `@types` package is needed and the browser bundle stays unchanged.
 *
 * Based on the Web Speech API Draft Community Group Report:
 * https://webaudio.github.io/web-speech-api/
 */

export {};

declare global {
  type SpeechRecognitionAvailabilityStatus =
    | 'unavailable'
    | 'downloadable'
    | 'downloading'
    | 'available';

  type SpeechRecognitionQuality = 'command' | 'dictation' | 'conversation';

  type SpeechRecognitionErrorCode =
    | 'no-speech'
    | 'aborted'
    | 'audio-capture'
    | 'network'
    | 'not-allowed'
    | 'service-not-allowed'
    | 'language-not-supported'
    | 'phrases-not-supported'
    | 'bad-grammar';

  interface SpeechRecognitionOptions {
    langs: string[];
    processLocally?: boolean;
    quality?: SpeechRecognitionQuality;
  }

  interface SpeechRecognitionEventMap {
    audioend: Event;
    audiostart: Event;
    end: Event;
    error: SpeechRecognitionErrorEvent;
    nomatch: SpeechRecognitionEvent;
    result: SpeechRecognitionEvent;
    soundend: Event;
    soundstart: Event;
    speechend: Event;
    speechstart: Event;
    start: Event;
  }

  interface SpeechRecognitionEvent extends Event {
    readonly resultIndex: number;
    readonly results: SpeechRecognitionResultList;
  }

  interface SpeechRecognitionErrorEvent extends Event {
    readonly error: SpeechRecognitionErrorCode;
    readonly message: string;
  }

  interface SpeechRecognitionResult {
    readonly speechStartTime?: number;
    readonly speechEndTime?: number;
  }

  interface SpeechRecognition extends EventTarget {
    lang: string;
    continuous: boolean;
    interimResults: boolean;
    maxAlternatives: number;
    processLocally: boolean;
    unspokenPunctuation: boolean;
    quality?: SpeechRecognitionQuality;
    onaudiostart: ((ev: Event) => void) | null;
    onsoundstart: ((ev: Event) => void) | null;
    onspeechstart: ((ev: Event) => void) | null;
    onspeechend: ((ev: Event) => void) | null;
    onsoundend: ((ev: Event) => void) | null;
    onaudioend: ((ev: Event) => void) | null;
    onresult: ((ev: SpeechRecognitionEvent) => void) | null;
    onnomatch: ((ev: SpeechRecognitionEvent) => void) | null;
    onerror: ((ev: SpeechRecognitionErrorEvent) => void) | null;
    onstart: ((ev: Event) => void) | null;
    onend: ((ev: Event) => void) | null;
    start(audioTrack?: MediaStreamTrack): void;
    stop(): void;
    abort(): void;
    addEventListener<K extends keyof SpeechRecognitionEventMap>(
      type: K,
      listener: (ev: SpeechRecognitionEventMap[K]) => void,
      options?: boolean | AddEventListenerOptions
    ): void;
    removeEventListener<K extends keyof SpeechRecognitionEventMap>(
      type: K,
      listener: (ev: SpeechRecognitionEventMap[K]) => void,
      options?: boolean | EventListenerOptions
    ): void;
  }

  interface SpeechRecognitionConstructor {
    new (): SpeechRecognition;
    available(options: SpeechRecognitionOptions): Promise<SpeechRecognitionAvailabilityStatus>;
    install(options: SpeechRecognitionOptions): Promise<boolean>;
  }

  interface Window {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  }
}
