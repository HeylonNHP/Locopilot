/**
 * The one Whisper model of this tab.
 *
 * It outlives the dictation provider on purpose: the composer unmounts on every
 * turn, and reloading half a gigabyte after each message would be useless. The
 * worker is stopped after a while without use, which frees the GPU memory.
 */

import type { WorkerRequest, WorkerResponse } from './protocol';

export interface WorkerLike {
  postMessage(message: WorkerRequest): void;
  addEventListener(type: 'message', listener: (event: { data: WorkerResponse }) => void): void;
  addEventListener(type: 'error', listener: (event: { message?: string }) => void): void;
  terminate(): void;
}

export interface WhisperEngine {
  isLoaded(): boolean;
  load(): Promise<void>;
  transcribe(audio: Float32Array, vocabulary: string, language: string): Promise<string>;
  /** Minutes without use before the model is unloaded; 0 keeps it. */
  setUnloadMinutes(minutes: number): void;
}

export interface WhisperEngineOptions {
  createWorker: () => WorkerLike;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

type Request = WorkerRequest extends infer R
  ? R extends WorkerRequest
    ? Omit<R, 'seq'>
    : never
  : never;

export function createWhisperEngine(options: WhisperEngineOptions): WhisperEngine {
  const schedule = options.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancel =
    options.clearTimeout ??
    ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let worker: WorkerLike | null = null;
  let loaded = false;
  let seq = 0;
  let queued = 0;
  let unloadMinutes = 10;
  let idleTimer: unknown = null;
  /** Requests run one at a time: the model cannot run two at once. */
  let tail: Promise<unknown> = Promise.resolve();
  const waiting = new Map<number, (response: WorkerResponse) => void>();

  const discard = (reason: string) => {
    worker?.terminate();
    worker = null;
    loaded = false;
    for (const [id, settle] of waiting) settle({ seq: id, error: reason });
    waiting.clear();
  };

  const clearIdleTimer = () => {
    if (idleTimer !== null) cancel(idleTimer);
    idleTimer = null;
  };

  const startIdleTimer = () => {
    clearIdleTimer();
    if (unloadMinutes > 0 && queued === 0 && worker) {
      idleTimer = schedule(() => discard('unloaded'), unloadMinutes * 60_000);
    }
  };

  const getWorker = (): WorkerLike => {
    if (worker) return worker;
    const created = options.createWorker();
    created.addEventListener('message', ({ data }) => {
      waiting.get(data.seq)?.(data);
      waiting.delete(data.seq);
    });
    created.addEventListener('error', (event) => {
      if (worker === created) discard(event.message ?? 'The speech model stopped working.');
    });
    worker = created;
    return created;
  };

  const send = (request: Request): Promise<string> => {
    queued += 1;
    clearIdleTimer();
    const run = async () => {
      try {
        const response = await new Promise<WorkerResponse>((resolve) => {
          const id = ++seq;
          waiting.set(id, resolve);
          getWorker().postMessage({ ...request, seq: id } as WorkerRequest);
        });
        if (response.error !== undefined) {
          // A lost GPU device leaves the worker useless: start a new one next time.
          discard(response.error);
          throw new Error(response.error);
        }
        loaded = true;
        return response.text ?? '';
      } finally {
        queued -= 1;
        startIdleTimer();
      }
    };
    const result = tail.then(run, run);
    tail = result.catch(() => {});
    return result;
  };

  return {
    isLoaded: () => loaded,
    async load() {
      await send({ type: 'load' });
    },
    transcribe: (audio, vocabulary, language) =>
      send({ type: 'transcribe', audio, vocabulary, language }),
    setUnloadMinutes(minutes) {
      unloadMinutes = minutes;
      startIdleTimer();
    },
  };
}

let shared: WhisperEngine | null = null;

export function getWhisperEngine(): WhisperEngine {
  shared ??= createWhisperEngine({
    createWorker: () =>
      new Worker('/api/speech-assets/runtime/worker.js', { type: 'module' }) as WorkerLike,
  });
  return shared;
}
