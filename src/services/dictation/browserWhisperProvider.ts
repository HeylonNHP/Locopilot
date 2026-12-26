/**
 * Whisper large-v3-turbo running in the browser on the GPU. Audio never leaves
 * the tab. Needs `npm run speech:setup` once, and WebGPU.
 *
 * Unlike Web Speech, text arrives after the phrase it belongs to, also after
 * `stop()` (status `transcribing`). There is no fallback to another engine.
 */

import type {
  DictationHandlers,
  DictationProvider,
  DictationSettings,
  DictationStatusInfo,
} from '@/types/dictation';

import { createVadRecorder, type Recorder, type RecorderFactory } from './whisper/recorder';
import { getWhisperEngine, type WhisperEngine } from './whisper/whisperEngine';

/** Whisper reads at most 30 s of audio at once. */
const MAX_SEGMENT_SAMPLES = 28 * 16_000;

/** Why this browser cannot run the engine, or null when it can. */
export async function findWhisperProblem(): Promise<string | null> {
  const nav = globalThis.navigator as Navigator & {
    gpu?: { requestAdapter(): Promise<unknown> };
  };
  if (!nav?.mediaDevices?.getUserMedia) {
    return 'The microphone needs localhost or HTTPS.';
  }
  if (!nav.gpu || !(await nav.gpu.requestAdapter())) {
    const hint = nav.userAgent?.includes('Firefox')
      ? ' In Firefox, open about:config, set dom.webgpu.enabled to true and restart Firefox.'
      : '';
    return `Whisper in the browser needs WebGPU, which this browser does not offer on this computer.${hint}`;
  }
  const setup = await fetch('/api/speech-assets/runtime/setup.json', { cache: 'no-store' });
  if (!setup.ok) return 'The speech model is not installed. Run "npm run speech:setup" first.';
  return null;
}

export interface BrowserWhisperOptions {
  getSettings?: () => DictationSettings;
  engine?: WhisperEngine;
  createRecorder?: RecorderFactory;
  findProblem?: () => Promise<string | null>;
}

const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createBrowserWhisperProvider(
  handlers: DictationHandlers,
  options: BrowserWhisperOptions = {}
): DictationProvider {
  const engine = () => options.engine ?? getWhisperEngine();
  const createRecorder = options.createRecorder ?? createVadRecorder;
  const findProblem = options.findProblem ?? findWhisperProblem;
  const settings = () => options.getSettings?.() ?? { vocabulary: '', unloadMinutes: 10 };

  let recorder: Recorder | null = null;
  /** The user wants the microphone on. */
  let recording = false;
  /** Bumped to disown a recorder that is still starting. */
  let session = 0;
  /** Bumped to discard phrases not yet transcribed. */
  let epoch = 0;
  let pending = 0;
  /** Recorders still handing over their last phrase. */
  let flushing = 0;
  let disposed = false;
  let language = 'en';
  let tail: Promise<void> = Promise.resolve();

  const report = (info: DictationStatusInfo) => handlers.onStatus(info);

  const reportIdle = () => {
    if (pending > 0 || flushing > 0 || recording) return;
    report({ status: 'ready' });
  };

  const transcribe = (audio: Float32Array) => {
    const mine = epoch;
    pending += 1;
    if (recording) handlers.onInterim('(transcribing…)');
    tail = tail.then(async () => {
      try {
        if (mine !== epoch) return;
        const text = await engine().transcribe(audio, settings().vocabulary, language);
        if (mine === epoch && text) handlers.onFinal(text);
      } catch (err) {
        if (mine !== epoch) return;
        api.abort();
        report({ status: 'error', message: `Transcription failed: ${describe(err)}` });
      } finally {
        pending -= 1;
        if (mine === epoch) {
          if (pending === 0) handlers.onInterim('');
          reportIdle();
        }
      }
    });
  };

  const onSegment = (audio: Float32Array) => {
    for (let at = 0; at < audio.length; at += MAX_SEGMENT_SAMPLES) {
      transcribe(audio.slice(at, at + MAX_SEGMENT_SAMPLES));
    }
  };

  const fail = (err: unknown) => {
    recording = false;
    void recorder?.destroy();
    recorder = null;
    const denied = err instanceof Error && err.name === 'NotAllowedError';
    report({
      status: 'error',
      message: denied
        ? 'Microphone permission was denied. Allow microphone access for this site and try again.'
        : `Dictation could not start: ${describe(err)}`,
    });
  };

  const api: DictationProvider = {
    id: 'browser-whisper',
    finalisesAfterStop: true,

    async prepare(): Promise<boolean> {
      try {
        const problem = await findProblem();
        if (problem) {
          report({ status: 'unsupported', message: problem });
          return false;
        }
        if (!engine().isLoaded()) {
          report({ status: 'downloading', message: 'Loading the speech model onto the GPU…' });
        }
        engine().setUnloadMinutes(settings().unloadMinutes);
        await engine().load();
        return !disposed;
      } catch (err) {
        report({ status: 'error', message: `Could not load the speech model: ${describe(err)}` });
        return false;
      }
    },

    start(lang: string): void {
      if (disposed || recording) return;
      recording = true;
      language = lang.split('-')[0]?.toLowerCase() || 'en';
      const mine = ++session;
      report({ status: 'processing', message: 'Starting the microphone…' });
      void (async () => {
        try {
          const created = await createRecorder({ onSegment });
          if (mine !== session) return void created.destroy();
          recorder = created;
          await created.start();
          if (mine !== session) return void created.destroy();
          report({ status: 'listening' });
        } catch (err) {
          if (mine === session) fail(err);
        }
      })();
    },

    stop(): void {
      if (!recording) return;
      recording = false;
      session += 1;
      const stopped = recorder;
      recorder = null;
      handlers.onInterim('');
      if (!stopped) return reportIdle();
      flushing += 1;
      report({ status: 'transcribing', message: 'Transcribing…' });
      void stopped
        .stop()
        .catch(() => {})
        .finally(() => {
          flushing -= 1;
          reportIdle();
        });
    },

    abort(): void {
      recording = false;
      session += 1;
      epoch += 1;
      void recorder?.destroy();
      recorder = null;
      handlers.onInterim('');
    },

    dispose(): void {
      disposed = true;
      api.abort();
    },
  };
  return api;
}
