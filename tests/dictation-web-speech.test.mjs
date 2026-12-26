/**
 * Unit tests for the swappable dictation provider framework.
 *
 * The Web Speech provider is tested with a fake `SpeechRecognitionConstructor`
 * injected through `createWebSpeechLocalProvider` options, so no browser or DOM
 * is needed. Focus: the "never falls back to cloud" guarantee, interim/final
 * commit without duplicates, restart-on-end without an infinite loop, and
 * terminal error classification.
 */

import { describe, expect, test } from '@jest/globals';

import {
  createWebSpeechLocalProvider,
  supportsOnDeviceSpeech,
} from '../src/services/dictation/webSpeechLocalProvider.ts';
import { createDictationProvider } from '../src/services/dictation/registry.ts';
import {
  DEFAULT_DICTATION_CONFIG,
  isDictationConfig,
  isDictationProviderId,
  resolveDictationConfig,
} from '../src/services/dictation/defaults.ts';

/** Minimal fake SpeechRecognition implementing the on-device capability trio. */
function makeFakeCtor({ available = 'available', install = true } = {}) {
  const instances = [];
  class FakeRecognition {
    constructor() {
      this.lang = '';
      this.continuous = false;
      this.interimResults = false;
      this.maxAlternatives = 1;
      this.processLocally = false;
      this.listeners = { error: [] };
      this.onresult = null;
      this.onend = null;
      this.startCalls = 0;
      this.stopCalls = 0;
      this.abortCalls = 0;
      instances.push(this);
    }
    start() {
      this.startCalls += 1;
    }
    stop() {
      this.stopCalls += 1;
      this.onend?.({ type: 'end' });
    }
    abort() {
      this.abortCalls += 1;
      this.onend?.({ type: 'end' });
    }
    emitResult(results, resultIndex = 0) {
      this.onresult?.({ type: 'result', resultIndex, results });
    }
    addEventListener(type, fn) {
      this.listeners[type]?.push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners[type];
      if (list) this.listeners[type] = list.filter((f) => f !== fn);
    }
    emitError(error) {
      for (const fn of [...(this.listeners.error ?? [])]) fn({ type: 'error', error, message: '' });
    }
    emitEnd() {
      this.onend?.({ type: 'end' });
    }
    static async available() {
      return available;
    }
    static async install() {
      return install;
    }
  }
  FakeRecognition.prototype.processLocally = false;
  FakeRecognition.instances = instances;
  return FakeRecognition;
}

function makeHarness(overrides = {}) {
  const handlers = {
    onInterim: () => {},
    onFinal: () => {},
    onStatus: () => {},
  };
  const timers = [];
  const setTimeout = (fn) => {
    timers.push(fn);
    return timers.length;
  };
  const clearTimeout = () => {};
  const provider = createWebSpeechLocalProvider(handlers, {
    setTimeout,
    clearTimeout,
    ...overrides,
  });
  return { provider, handlers, timers, flushTimers: () => timers.splice(0).forEach((fn) => fn()) };
}

describe('capability gate (never falls back to cloud)', () => {
  test('rejects a constructor without the on-device trio', () => {
    expect(supportsOnDeviceSpeech(undefined)).toBe(false);
    expect(supportsOnDeviceSpeech(/** @type {any} */ (class {}))).toBe(false);
    const partial = class {};
    partial.prototype.processLocally = false;
    expect(supportsOnDeviceSpeech(/** @type {any} */ (partial))).toBe(false);
  });

  test('prepare() reports unsupported and never calls start() on Safari-like ctor', async () => {
    const statuses = [];
    const Ctor = class {};
    const { provider } = makeHarness({ ctor: Ctor });
    const handlers = { onInterim: () => {}, onFinal: () => {}, onStatus: (i) => statuses.push(i) };
    const p = createWebSpeechLocalProvider(handlers, { ctor: Ctor });
    expect(await p.prepare('en-AU')).toBe(false);
    expect(statuses.at(-1).status).toBe('unsupported');
    p.start('en-AU');
    expect(Ctor.instances ?? []).toHaveLength(0);
    expect(provider.id).toBe('web-speech-local');
  });

  test('sets processLocally = true before start()', async () => {
    const Ctor = makeFakeCtor();
    const { provider } = makeHarness({ ctor: Ctor });
    expect(await provider.prepare('en-AU')).toBe(true);
    provider.start('en-AU');
    const rec = Ctor.instances[0];
    expect(rec.processLocally).toBe(true);
    expect(rec.lang).toBe('en-AU');
    expect(rec.continuous).toBe(true);
    expect(rec.interimResults).toBe(true);
  });

  test('install() receives processLocally: true', async () => {
    const Ctor = makeFakeCtor({ available: 'downloadable' });
    let installOptions = null;
    Ctor.available = async () => (installOptions ? 'available' : 'downloadable');
    Ctor.install = async (opts) => {
      installOptions = opts;
      return true;
    };
    const { provider } = makeHarness({ ctor: Ctor });
    expect(await provider.prepare('en-AU')).toBe(true);
    expect(installOptions).toEqual({ langs: ['en-AU'], processLocally: true });
  });
});

describe('interim and final text', () => {
  test('commits final chunks once and shows interim text separately', () => {
    const Ctor = makeFakeCtor();
    const finals = [];
    const interims = [];
    const p = createWebSpeechLocalProvider(
      {
        onFinal: (t) => finals.push(t),
        onInterim: (t) => interims.push(t),
        onStatus: () => {},
      },
      { ctor: Ctor }
    );
    p.start('en-US');
    const rec = Ctor.instances[0];
    rec.emitResult([{ isFinal: false, 0: { transcript: 'hello' } }], 0);
    rec.emitResult([{ isFinal: true, 0: { transcript: 'hello world' } }], 0);
    // Re-emit from index 0 (some engines do): must not duplicate.
    rec.emitResult(
      [
        { isFinal: true, 0: { transcript: 'hello world' } },
        { isFinal: false, 0: { transcript: 'and more' } },
      ],
      0
    );
    expect(finals).toEqual(['hello world']);
    expect(interims.at(-1)).toBe('and more');
  });
});

describe('restart-on-end and terminal errors', () => {
  test('restarts after a no-speech auto-end while listening, then stops cleanly', () => {
    const Ctor = makeFakeCtor();
    const { provider, flushTimers } = makeHarness({ ctor: Ctor });
    provider.start('en-US');
    const rec = Ctor.instances[0];
    rec.emitError('no-speech');
    rec.emitEnd();
    flushTimers();
    expect(rec.startCalls).toBe(2);
    provider.stop();
    expect(rec.stopCalls).toBe(1);
    flushTimers();
    expect(rec.startCalls).toBe(2);
  });

  test('caps consecutive empty restarts to avoid a hot loop', () => {
    const Ctor = makeFakeCtor();
    const statuses = [];
    const p = createWebSpeechLocalProvider(
      { onInterim: () => {}, onFinal: () => {}, onStatus: (i) => statuses.push(i) },
      { ctor: Ctor, setTimeout: (fn) => fn(), clearTimeout: () => {} }
    );
    p.start('en-US');
    const rec = Ctor.instances[0];
    for (let i = 0; i < 10; i++) {
      rec.emitError('no-speech');
      rec.emitEnd();
    }
    expect(rec.startCalls).toBeLessThanOrEqual(6);
    expect(statuses.some((s) => s.status === 'error')).toBe(true);
  });

  test.each([
    'service-not-allowed',
    'language-not-supported',
    'not-allowed',
    'audio-capture',
    'network',
  ])('treats %s as terminal and never reconnects', (code) => {
    const Ctor = makeFakeCtor();
    const statuses = [];
    const p = createWebSpeechLocalProvider(
      { onInterim: () => {}, onFinal: () => {}, onStatus: (i) => statuses.push(i) },
      { ctor: Ctor, setTimeout: (fn) => fn(), clearTimeout: () => {} }
    );
    p.start('en-US');
    const rec = Ctor.instances[0];
    rec.emitError(code);
    rec.emitEnd();
    expect(rec.startCalls).toBe(1);
    expect(statuses.some((s) => s.status === 'error')).toBe(true);
  });
});

describe('registry and defaults', () => {
  test('unknown provider id falls back to none', () => {
    const p = createDictationProvider(/** @type {any} */ ('mystery-engine'), {
      onInterim: () => {},
      onFinal: () => {},
      onStatus: () => {},
    });
    expect(p.id).toBe('none');
  });

  test('defaults are off by default with local-only provider', () => {
    expect(DEFAULT_DICTATION_CONFIG).toEqual({
      provider: 'web-speech-local',
      language: 'en-US',
      enabled: false,
    });
  });

  test('guards validate provider ids, config shape and resolve fallbacks', () => {
    expect(isDictationProviderId('web-speech-local')).toBe(true);
    expect(isDictationProviderId('cloud-thing')).toBe(false);
    expect(isDictationConfig({ enabled: true })).toBe(true);
    expect(isDictationConfig({ unknown: 1 })).toBe(false);
    expect(isDictationConfig(null)).toBe(false);
    expect(resolveDictationConfig({ enabled: true, provider: 'bogus' }).provider).toBe(
      'web-speech-local'
    );
  });
});
