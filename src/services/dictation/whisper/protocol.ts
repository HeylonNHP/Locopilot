/** Messages between the page (`whisperEngine.ts`) and the worker. Types only. */

export type WorkerRequest =
  | { seq: number; type: 'load' }
  | {
      seq: number;
      type: 'transcribe';
      audio: Float32Array;
      /** Words the model should expect; empty for none. */
      vocabulary: string;
      /** Whisper language code, e.g. `en`. */
      language: string;
    };

export type WorkerResponse = { seq: number; text?: string | undefined; error?: string };
