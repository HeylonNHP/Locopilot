# Browser Whisper dictation plan

Researched 2026-12-26. Nothing is implemented. No model has been downloaded or
run; untested claims are in `CONFIRMATIONS.md` C-080.

## Phase 0 result (2026-12-26): passed

20 read sentences (5–7 s each), one speaker, Samson Meteor mic, RTX 5070 Laptop,
Chrome 159. A PS3 emulator was also using the GPU (2.3 GB).

| Model (with vocabulary prompt) | Ordinary words wrong | Project words | Median time | GPU memory added |
| ------------------------------ | -------------------- | ------------- | ----------- | ---------------- |
| turbo fp16+q4                  | 1.0 %                | 12/12         | 0.62 s      | 2.7 GB           |
| turbo q4+q4                    | 1.0 %                | 12/12         | 0.85 s      | 2.1 GB           |
| **turbo q4f16** (0.56 GB)      | **1.0 %**            | **12/12**     | **0.75 s**  | **1.4 GB**       |
| distil-large-v3.5 q4f16        | 3.1 %                | 10/12         | 0.79 s      | 1.3 GB           |

- **Use turbo q4f16.** All three precisions gave identical scores, and it needs
  the least memory and download.
- The vocabulary prompt matters: without it turbo heard "The Ollama server" as
  "The alarm was so", and wrote `numctx`, `typescript` and `web GPU`. No
  sentence without project words changed. The prompt made distil worse.
- Load from local disk 2.9 s (turbo q4f16). Over 60 transcriptions of an 11 s
  clip, median about 1 s and memory grew about 40 MB (140 MB for q4+q4, 90 MB
  for fp16+q4).
- Limits: read speech, not spontaneous; the vocabulary list held exactly the
  tested terms; no test with silence or noise; not compared with option 4 or
  Web Speech.
- The test page, models and recordings are in `dist/whisper-spike/` (ignored by
  Git). `node accuracy.mjs` there repeats the comparison.

## Built (2026-12-26)

The engine is in the app as `browser-whisper`. Differences from the plan below:
no `navigator.storage.persist()` or browser model cache (the files are served
from this computer), and no choice of precision. It was run end to end in Chrome
with a recording played as the microphone: both sentences came out word for word
and the page made no request to another host.

## Recommendation

Add a second dictation provider, `browser-whisper`: **Whisper large-v3-turbo** on
**WebGPU**, using Transformers.js in a Web Worker, with the audio cut at pauses.
Measure it first (Phase 0) and only then build it.

This is a different shape from "Whisper tiny/base on the CPU". The owner wants
high accuracy, and this machine can run the large model on its GPU.

## Checked on this machine (2026-12-26)

- RTX 5070 Laptop, 8 GB (99 MB in use at the time), driver 620.85.02, Wayland,
  Chrome 159.
- Chrome **with a window and no extra flags** returns an NVIDIA `blackwell`
  WebGPU adapter with `shader-f16`, `maxBufferSize` 4 GB.
- Headless Chrome returns no adapter with or without flags, so automated tests
  cannot exercise the GPU path headless.
- Not checked: Firefox. Third-party sources say its WebGPU is off on Linux.

## Model

Sizes are from the Hugging Face file listing of
`onnx-community/whisper-large-v3-turbo` (revision `360ebcde2559`).

| Encoder + decoder (merged) | Download | Note                                              |
| -------------------------- | -------- | ------------------------------------------------- |
| fp16 + q4                  | 1.61 GB  | Start here: least quantised encoder               |
| q4 + q4                    | 0.76 GB  |                                                   |
| q4f16 + q4f16              | 0.56 GB  | Smallest; adopt if Phase 0 shows no accuracy loss |

Candidates to measure against it:

- `distil-whisper/distil-large-v3.5-ONNX`: same encoder size, smaller decoder
  (164–301 MB), English only, expected to be faster.
- **Parakeet TDT 0.6B v3**: not recommended now. Sources say Transformers.js
  4.3.2 has no transducer decoder, so it needs a fork or our own decoder.

Full large-v3 was not evaluated: it is much larger and slower than turbo.

### Published accuracy

Word error rates from third-party comparison articles, read only as search
summaries. Lower is better. The two rankings disagree.

| Benchmark            | Whisper large-v3-turbo | Parakeet TDT v3           |
| -------------------- | ---------------------- | ------------------------- |
| Open ASR Leaderboard | 7.0–7.8 %              | 5.7–6.3 %                 |
| AA-WER               | 4.6 %                  | 6.4 % (estimate, from v2) |

None found covers Australian English, so Phase 0 decides.

## Refinements

1. **Project vocabulary.** Transformers.js 4.3.2 declares `prompt_ids` but the
   generation code does not use it. A community workaround builds
   `decoder_input_ids` as `<|startofprev|>` + vocabulary tokens +
   `<|startoftranscript|><|en|><|transcribe|><|notimestamps|>`, then strips the
   prompt from the output. Keep the vocabulary short (the decoder has 448
   positions in all).
2. **Cut at pauses.** Run Silero voice-activity detection
   (`@ricky0123/vad-web`) and transcribe each phrase as it ends. Text appears
   while the user is still dictating, silent audio is never sent to the model
   (the usual cause of invented phrases), and no phrase exceeds Whisper's 30 s.
3. **One long-lived worker.** `ChatInput` unmounts on every turn and the hook
   disposes its provider. The model must live in a module-level singleton, not
   in the provider, or it reloads after every message.
4. **Free the GPU when idle.** Unload after 10 minutes without dictation
   (setting). Each open tab loads its own copy.
5. **No silent downgrade.** Without a WebGPU adapter, report that and offer the
   existing Web Speech engine. Do not quietly fall back to a tiny CPU model.
   Web Speech does not currently work on this machine either: Chrome reports it
   `unavailable` (its speech component is not installed).
6. **Nothing fetched at run time.** A script downloads a pinned model revision,
   checks hashes, and puts it with the ONNX Runtime files in a git-ignored folder
   the app serves (`env.allowRemoteModels = false`, `env.localModelPath`,
   `env.backends.onnx.wasm.wasmPaths`). The voice-activity package has its own
   model, worklet and ONNX Runtime files, so point its `baseAssetPath` and
   `onnxWASMBasePath` at the same folder. Serve the files through a route
   handler unless it is confirmed that `next start` serves files added to
   `public/` after the build. Audio never leaves the tab.
7. **Bundle the worker separately** with esbuild into `public/`, so it does not
   depend on how Turbopack handles workers and `onnxruntime-node`.

## New dependencies

- `@huggingface/transformers` (4.3.2 checked).
- `@ricky0123/vad-web` (0.0.31 checked). It depends on `onnxruntime-web`
  `^1.17.0`, which may put a second copy of the runtime in the tree.
- `esbuild`, as a direct dev dependency. The tests already import it, but
  `package.json` does not list it.

## Changes to the existing framework

A new engine does need changes outside its own module:

- **Status.** A batch engine has a "transcribing" state after Stop. `processing`
  currently means "starting the microphone", and `useDictation.toggle` treats it
  as something to stop and then shows `ready`. Add a `transcribing` status.
- **Unfinished text.** Text arrives after Stop. Sending a message unmounts the
  composer and would drop it, so Send must wait for it or say it was lost.
- **Settings.** Model, precision, vocabulary and idle unload, added to
  `DictationConfig`, `isDictationConfig`, `PUT /api/config`, the store and the
  Settings section.
- **Registry and ids.** `DICTATION_PROVIDER_IDS` and one factory.

## Phases

0. **Spike, outside the app** (decides everything else). A scratch page that
   records about 20 sentences in the owner's voice, including project words
   (`numCtx`, `Ollama`, `sub-agent`, file names), and saves them as WAV. Compare
   turbo at all three precisions, and distil-large-v3.5 at q4f16, with and
   without the vocabulary prompt. Send the same WAV files to option 4's `curl`
   command to compare the two plans.
   Needs the owner's permission for about **3.1 GB** of model downloads (turbo
   2.6 GB, sharing one q4 decoder; distil 0.5 GB). Option 4's model is another
   2.5 GB if it is compared.
   **Go if:** under 5 % of ordinary words are wrong and project words are
   acceptable to the owner (both thresholds are proposals); a 10 s phrase takes
   under 2 s; GPU memory stays under 4 GB and does not grow over 30 phrases; a
   second load from cache takes under 10 s.
1. Model fetch script and serving, with hash checks.
2. Worker and singleton (load, progress, transcribe, unload, device lost).
3. Capture: `AudioWorklet` at 16 kHz mono, voice-activity cutting.
4. Provider, `transcribing` status, Send behaviour, settings.
5. Tests with a fake worker; one manual check with a real microphone.

## Risks

- Broken timestamp segments with a WebGPU Whisper model are reported
  (transformers.js issue 1590); the reporter suspects fp16 precision. Phase 0
  compares precisions.
- GPU memory leaks in Whisper have been reported. The latest (issue 1967,
  word timestamps) has a fix merged on 2026-12-23; whether a release includes it
  was not checked. This design asks for no timestamps.
- The GPU is shared with anything else using it, and laptops use more battery.
- The microphone still needs `localhost` or HTTPS.

## Against option 4 (`SPEECH_INPUT_PLAN.md`)

A local `llama-server` with Qwen3-ASR remains less code and needs no model
download script or worker. This plan's advantage is that there is no second
program to start. Phase 0 is worth doing before choosing.

## Sources

- <https://huggingface.co/onnx-community/whisper-large-v3-turbo>
- <https://github.com/huggingface/transformers.js> (tag `4.3.2`,
  `models/whisper/modeling_whisper.js`; issues 1590 and 1967)
- <https://rasgaard.github.io/posts/whisper-prompt-js.html>
- <https://github.com/ysdede/tdt-webgpu-demo>
- <https://www.arunbaby.com/speech-tech/0073-whisper-vs-parakeet-asr-decision/>,
  <https://dev.to/yapapp/parakeet-tdt-v3-vs-whisper-large-v3-turbo-vs-apple-speech-25-language-on-device-benchmark-on-apple-3d5n>
  (accuracy comparisons, not opened directly)
