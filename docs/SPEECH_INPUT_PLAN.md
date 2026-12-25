# Speech input (dictation) plan

Researched 2026-12-22. Nothing here is built or run yet. Untested claims are in
`CONFIRMATIONS.md` C-079.

## Recommendation

Record in the browser, transcribe on a local `llama-server` running
**Qwen3-ASR 1.7B**, and insert the text at the caret for editing before sending.

Why:

- `llama-server` has `POST /v1/audio/transcriptions` (checked in the source at
  `v1.1.1`, the Arch package version, and at `b13368`, the build on the home
  llama.cpp server).
- For Qwen3-ASR, the request's `prompt` field is passed to the model as context
  (the system turn), so it can carry project words (`numCtx`, `Ollama`, file names).
- Arch ships it in the official repositories (`llama-cpp`, `ggml-cuda`). No Python
  or Docker.
- Model files (Q8_0 plus mmproj) are about 2.5 GB. The laptop has an 8 GB
  RTX 5070, and the active chat model runs on another machine.
- Apache-2.0. The model card lists English accents among its coverage.

Do not load it into the existing home server's router: it reports
`max_instances: 1`, so an ASR request would swap out the chat model.

No new npm dependency is needed for the first version.

## Try the engine first (no code)

```bash
sudo pacman -S llama-cpp ggml-cuda
```

```bash
llama-server -hf ggml-org/Qwen3-ASR-1.7B-GGUF:Q8_0 -c 8192 --host 127.0.0.1 --port 8081
```

```bash
ffmpeg -f pulse -i default -t 8 -ar 16000 -ac 1 /tmp/dictation-test.wav
```

```bash
curl http://127.0.0.1:8081/v1/audio/transcriptions -F file=@/tmp/dictation-test.wav -F prompt="Locopilot, Ollama, numCtx, sub-agent"
```

The second command downloads the model on first run. If the text is not good
enough, compare the engines under "Alternatives" before writing any code.

## Design

1. **Capture** (`useDictation` hook): `getUserMedia`, record, convert to 16 kHz
   mono WAV in the browser (`decodeAudioData`, `OfflineAudioContext`).
   `llama-server` accepts WAV, MP3 and FLAC, not the WebM that browsers record.
2. **Route** `POST /api/transcribe` (multipart): size cap, same-origin check, then
   forward with the `openai` SDK (`audio.transcriptions.create`). The existing
   `guardSameOriginMutation` requires JSON, so split out its Origin and
   `Sec-Fetch-Site` checks.
3. **Settings**: a separate `speech` block (`baseUrl`, `model`, `vocabulary`,
   optional key that is never returned to the page). Not a `providers` entry,
   which would list the ASR model as a chat model.
4. **UI**: a mic button beside the paperclip in `ChatInput`; click to start and
   stop, Esc to cancel. Insert at the caret; never send automatically. Show
   recording and transcribing states, and announce them with `aria-live`.
5. **Later**: `SteerInput`, push-to-talk key, automatic stop on silence
   (`@ricky0123/vad-web`), live partial text (`llama-server` has a realtime
   websocket in `master`; not evaluated).

## Where the microphone will work

Browsers allow the microphone only on `localhost` or HTTPS. The app serves plain
HTTP on all interfaces, so `http://<LAN address>:3000` from another device will
not get a microphone without HTTPS.

## Alternatives

| Option                                                                                        | When to choose it                                                    | Drawback                                                                                                  |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `whisper.cpp` server (`whisper-cpp` in Arch) with `--inference-path /v1/audio/transcriptions` | Qwen3-ASR is not accurate enough                                     | Whether the Arch build uses CUDA is unchecked                                                             |
| Cohere Transcribe 2.0 on the same `llama-server` (`ggml-org/cohere-transcribe-2.0-GGUF`)      | Qwen3-ASR is not accurate enough; same route, only the model changes | Takes no vocabulary prompt; the Arch package (`v1.1.1`) has no Cohere handling, so it needs a newer build |
| Parakeet TDT 0.6B v3 behind an OpenAI-compatible wrapper                                      | Speed matters most                                                   | Third-party wrapper; word boosting depends on NeMo                                                        |
| speaches (faster-whisper)                                                                     | Docker preferred                                                     | Last release 2025-12-27, last commit 2026-04-18                                                           |
| Ollama `/v1/audio/transcriptions` (`gemma4` models, WAV only)                                 | A local Ollama is in use                                             | Ollama is not installed on this machine; the configured one is `ollama.com`                               |
| Chrome on-device Web Speech (`processLocally = true`)                                         | No server at all                                                     | Experimental, browser-specific; never fall back to cloud recognition silently                             |
| Desktop dictation (`handy-bin`, `hyprwhspr`, `voxtype-bin` in the AUR)                        | Dictation today, in any app                                          | Not part of Locopilot; KDE Wayland support unchecked                                                      |
| OpenAI, Groq, OpenRouter transcription                                                        | No local hardware                                                    | Audio leaves the machine                                                                                  |

Not recommended: `react-speech-recognition` (no on-device support found),
`smart-whisper` and `nodejs-whisper` (compile native code on install).

## Noticed during the research

`GET /api/config` returns the stored config, provider API keys included
(`src/app/api/config/route.ts`, confirmed by reading it), and the app binds to
all interfaces by default. Separate from dictation, but a `speech` key must not
go out the same way.

## Sources

- llama.cpp: <https://github.com/ggml-org/llama.cpp> (`tools/server/server.cpp`,
  `server-chat.cpp`, `common/chat.cpp`, `docs/multimodal.md`)
- Qwen3-ASR: <https://huggingface.co/Qwen/Qwen3-ASR-1.7B>,
  <https://huggingface.co/ggml-org/Qwen3-ASR-1.7B-GGUF>
- Ollama: <https://docs.ollama.com/api/audio-transcriptions>
- whisper.cpp server: <https://github.com/ggml-org/whisper.cpp/tree/master/examples/server>
- speaches: <https://github.com/speaches-ai/speaches>
- Parakeet: <https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3>
- Web Speech API: <https://developer.mozilla.org/docs/Web/API/SpeechRecognition>
