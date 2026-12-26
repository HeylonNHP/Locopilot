/**
 * Web Worker that runs Whisper large-v3-turbo (q4f16) on WebGPU.
 *
 * Bundled on its own by `scripts/speech-setup.mjs`, not by Next.js. Model and
 * runtime files come from this app only (`/api/speech-assets/`).
 */

import {
  AutoProcessor,
  AutoTokenizer,
  env,
  WhisperForConditionalGeneration,
} from '@huggingface/transformers';

import type { WorkerRequest, WorkerResponse } from './protocol';

import { installPollKick, type PollKickTargets } from './pollKick';

const ASSETS = '/api/speech-assets/';
const MODEL = 'onnx-community/whisper-large-v3-turbo';
/** The decoder has 448 positions; the prompt and the reply share them. */
const MAX_VOCABULARY_TOKENS = 200;
const MAX_POSITIONS = 448;

env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = ASSETS;
// The files are already on this machine; a browser cache would duplicate them.
env.useBrowserCache = false;
if (env.backends.onnx.wasm) env.backends.onnx.wasm.wasmPaths = `${ASSETS}runtime/ort/`;

const gpu = globalThis as unknown as {
  GPUAdapter?: { prototype: PollKickTargets['adapter'] };
  GPUBuffer?: { prototype: PollKickTargets['buffer'] };
};
if (navigator.userAgent.includes('Firefox') && gpu.GPUAdapter && gpu.GPUBuffer) {
  installPollKick({ adapter: gpu.GPUAdapter.prototype, buffer: gpu.GPUBuffer.prototype });
}

interface Loaded {
  processor: Awaited<ReturnType<typeof AutoProcessor.from_pretrained>>;
  tokenizer: Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>;
  model: Awaited<ReturnType<typeof WhisperForConditionalGeneration.from_pretrained>>;
}
let loaded: Promise<Loaded> | null = null;

async function loadModel(): Promise<Loaded> {
  const [processor, tokenizer, model] = await Promise.all([
    AutoProcessor.from_pretrained(MODEL),
    AutoTokenizer.from_pretrained(MODEL),
    WhisperForConditionalGeneration.from_pretrained(MODEL, {
      device: 'webgpu',
      dtype: { encoder_model: 'q4f16', decoder_model_merged: 'q4f16' },
    }),
  ]);
  return { processor, tokenizer, model };
}

async function transcribe(
  { processor, tokenizer, model }: Loaded,
  { audio, vocabulary, language }: Extract<WorkerRequest, { type: 'transcribe' }>
): Promise<string> {
  const encode = (text: string) => tokenizer.encode(text, { add_special_tokens: false });
  const special = (token: string) => encode(token)[0] as number;
  const { input_features } = await processor(audio);

  // Transformers.js ignores `prompt_ids`, so a vocabulary prompt is given as
  // the start of the decoder's input, and cut off the output again.
  const words = vocabulary.trim()
    ? encode(` ${vocabulary.trim()}`).slice(0, MAX_VOCABULARY_TOKENS)
    : [];
  const prefix =
    words.length > 0
      ? [
          special('<|startofprev|>'),
          ...words,
          special('<|startoftranscript|>'),
          special(`<|${language}|>`),
          special('<|transcribe|>'),
          special('<|notimestamps|>'),
        ]
      : null;

  const options = prefix
    ? { decoder_input_ids: prefix, max_new_tokens: MAX_POSITIONS - prefix.length - 4 }
    : { language, task: 'transcribe', max_new_tokens: MAX_POSITIONS - 8 };
  const output = await model.generate({ inputs: input_features, ...options } as never);
  const ids = (output as { tolist(): (bigint | number)[][] }).tolist()[0] ?? [];
  const reply = ids.slice(prefix?.length ?? 0).map(Number);
  return tokenizer.decode(reply, { skip_special_tokens: true }).trim();
}

const scope = globalThis as unknown as {
  addEventListener(type: 'message', listener: (event: { data: WorkerRequest }) => void): void;
  postMessage(message: WorkerResponse): void;
};

scope.addEventListener('message', ({ data }) => {
  void (async () => {
    try {
      loaded ??= loadModel();
      const whisper = await loaded;
      const text = data.type === 'transcribe' ? await transcribe(whisper, data) : undefined;
      scope.postMessage({ seq: data.seq, text });
    } catch (err) {
      scope.postMessage({ seq: data.seq, error: err instanceof Error ? err.message : String(err) });
    }
  })();
});
