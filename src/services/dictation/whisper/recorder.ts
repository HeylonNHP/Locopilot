/**
 * Microphone capture cut at pauses, with Silero voice-activity detection. Only
 * speech reaches the model: silence is the usual cause of invented phrases.
 */

import type * as VadBundle from './vadBundle';

export interface RecorderHandlers {
  /** One phrase of 16 kHz mono audio. */
  onSegment: (audio: Float32Array) => void;
}

export interface Recorder {
  start(): Promise<void>;
  /** Release the microphone, delivering a phrase still being spoken. */
  stop(): Promise<void>;
  /** Release the microphone and drop anything not yet delivered. */
  destroy(): Promise<void>;
}

export type RecorderFactory = (handlers: RecorderHandlers) => Promise<Recorder>;

const RUNTIME = '/api/speech-assets/runtime/';

export const createVadRecorder: RecorderFactory = async (handlers) => {
  const url = `${RUNTIME}vad.js`;
  const { MicVAD } = (await import(
    /* webpackIgnore: true */ /* turbopackIgnore: true */ url
  )) as typeof VadBundle;
  let discarded = false;
  const vad = await MicVAD.new({
    model: 'v5',
    baseAssetPath: `${RUNTIME}vad/`,
    onnxWASMBasePath: `${RUNTIME}vad-ort/`,
    startOnLoad: false,
    // A pause this long ends a phrase.
    redemptionMs: 800,
    preSpeechPadMs: 300,
    minSpeechMs: 250,
    submitUserSpeechOnPause: true,
    onSpeechEnd: (audio) => {
      if (!discarded) handlers.onSegment(audio);
    },
  });
  const release = async () => {
    await vad.destroy();
  };
  return {
    start: () => vad.start(),
    async stop() {
      // `pause` hands over the unfinished phrase; `destroy` would not.
      await vad.pause();
      await release();
    },
    async destroy() {
      discarded = true;
      await release();
    },
  };
};
