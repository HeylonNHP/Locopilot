# Video input plan (`fetch_video`)

Researched 2026-12-23 with four sub-agents. **Nothing here is built yet** except
the prerequisite that shipped in commit `3146988` (tool-result media). Untested
claims are listed at the end and belong in `CONFIRMATIONS.md` as C-080 when
someone adds the entry.

## Why now

Qwen4-35B-A3B is natively multimodal: text, image and video in, text out.
The model side already works. What was missing was the wire.

**Shipped (`3146988`)**: a tool result's images now reach the model on the
OpenAI-compatible adapter. `function_call_output.output` is emitted as a content
list (`input_text` + `input_image`) instead of a bare string, and the list is the
only way a model can see an image a tool produced. A 400 fallback retries once
without the media and `src/services/toolMediaCache.ts` remembers the verdict per
(baseUrl, provider, model).

Everything below builds on that channel. The open question is whether a video
travels as **one media part** or as **N image parts**.

## The two pieces to build

1. **The model loads a video itself** — a `fetch_video` tool, modelled on
   `src/tools/impl/fetchImageTool.ts`. `fetch_image` accepts an http(s) URL or an
   absolute local path, returns base64 in `ToolCallResult.images`, the route puts
   it on the tool message (`src/app/api/chat/route.ts`, where `result.images` is
   attached), and the adapter emits the list. A video tool is the same shape with
   a different MIME and a size cap.
2. **The user uploads a video** — the composer currently refuses it, silently.

## Proven on the live llama.cpp server (b13368, 2026-12-23)

Measured against the owner's `llamacpp-home` provider
(`Qwen4-35B-A3B-…-UD-IQ4_XS` + `mmproj-Qwen4-35B-A3B-BF16.gguf`, `--ctx-size 500000`):

| Request shape on `/v1/responses` | Result |
| --- | --- |
| `input_image` + `data:image/png;base64,…` | works — the model described the image |
| **`input_image` + `data:video/mp4;base64,…`** | **works — native video**; the model said "a video shown via four frames" |
| `input_image` + `data:image/jpeg;base64,<mp4 bytes>` | accepted, but treated as **two separate images** — **the MIME prefix decides** |
| `input_video` | 400 `'type' must be one of 'input_text', 'input_image', or 'input_file'` |
| `video_url` | same 400 |
| `input_file` | 400 `'input_file' is not supported by llamacpp at this moment` |
| `function_call_output.output` as a content array | works (the shape the fix now emits) |
| `video_url` on `/v1/chat/completions` | works — but Locopilot never calls that endpoint |

**The single most important finding**: on llama.cpp a video is an `input_image`
part whose `image_url` is a `data:video/mp4;base64,…` URL. Nothing in the API
tells you that; the MIME string alone routes it.

## Provider matrix (what each endpoint accepts)

| Endpoint | Video? | Shape | Notes |
| --- | --- | --- | --- |
| llama.cpp `llama-server` `/v1/responses` | yes | `input_image` + `data:video/*` | verified live; needs an mmproj with video support; `--mmproj` is already loaded on the home server |
| llama.cpp `/v1/chat/completions` | yes | `video_url` | Locopilot never calls this endpoint |
| OpenAI proper | no direct part | `video_read` tool + `input_video_reference` | gpt-6.2 and earlier: none. 50 MiB/image cap, 512 MiB total inline |
| OpenRouter | yes | `input_video` (Responses) / `video_url` (Chat) | formats mp4, mpeg, mov, webm; **`qwen/qwen4-35b-a3b` is video-capable there** |
| NVIDIA NIM hosted `qwen/qwen4-35b-a3b` | **no** | — | model card: Input Types: Text, Image |
| NVIDIA NIM (other Qwen) | yes, chat only | `video_url` on `/v1/chat/completions` | "`/v1/responses` does not support video input" |
| vLLM | yes (chat) | `video_url` | `/v1/responses` unverified |
| SGLang | yes (chat) | `video_url` | **`/v1/responses` rejects `input_video` (400)** |
| Alibaba Model Studio `qwen4-max` | yes | `video_url` | max 2 h, 2 GB, 64 clips per request |
| Ollama `/api/chat` | **no** | — | `api.Message` has `Images` only; ollama.com rejects an mp4 in `images[]` ("expected image mime type, got video/mp4") |

Consequence: **the only endpoint Locopilot talks to that takes a video today is
llama.cpp's `/v1/responses`**, and only in the `data:video/*` form. A portable
implementation needs a per-provider branch (Responses `input_video` for
OpenRouter/Model Studio, `video_url` for chat-shaped endpoints, `data:video/*`
for llama.cpp) — or it ships llama.cpp-only first.

## Numbers (measured unless marked)

**Tokens** (from `usage.input_tokens` on the live server):

| Clip | Frames sampled | Real tokens | Locopilot's flat charge |
| --- | --- | --- | --- |
| 320×240, 2 s | 4 | 205 | 1,024 |
| 640×360, 10 s | 10 (1 fps) | 2,325 | 10,240 |
| 640×360, 30 s | 30 (1 fps) | 6,898 | 30,720 |

llama.cpp samples at **1 fps** here, ~225 tokens per 640×360 frame. Locopilot
charges a flat `IMAGE_TOKEN_ESTIMATE = 1024` per image (`src/constants.ts:85`),
which is resolution-blind — about 4.6× over at 640p — and a request carrying
images is never calibration-sampled (`src/services/tokenCalibration.ts:212`).

**Payload**: base64 is ×4/3. 10 s of 720p at 2 Mbps ≈ 3.3 MB base64.
Provider body caps (measured by the sub-agent): NVIDIA NIM ~25 MB → HTTP 400;
Ollama Cloud ~32 MiB → 400. Locopilot's own `/api/chat` has **no** limit (Next 16
route handler, no middleware/proxy) — so nothing protects it but the provider.

**Compaction**: the preserved window is `clamp(0.12 × numCtx, …)`
(`src/services/compact/constants.ts`). At 500k ctx that is 60k tokens — a 30 s
clip (6.9k) survives comfortably. At a 32k window it is 3.9k and anything larger
is summarised away. **Media inside the summarised slice is silently destroyed**:
no file in `src/services/compact/` mentions `images`.

**Storage**: `messages.images` is a base64 TEXT column. The dev DB is 37.3 MB with
87 % of it base64 images and one row holding 18.5 MB. The client re-POSTs the
whole transcript every turn and re-downloads it on every load. Inline base64
for video is not viable at those sizes.

## Implementation steps

### 0. Decide the approach (see Decisions below)

Nothing else can be settled until these are answered — particularly whether to
ship llama.cpp-only native video first, or the frame fallback that works everywhere.

### 1. MIME detection for video — a REQUIRED first step

`detectImageMimeTypeFromBase64` in `src/services/adapters/openaiCompatibleAdapter.ts`
knows png/jpeg/gif/webp/bmp and **defaults to `image/jpeg`**. Since the MIME prefix
is what decides image-vs-video on llama.cpp, a video labelled `image/jpeg` is
silently treated as two stills. Add magic-byte detection for mp4 (`ftyp` at offset
4), webm/mkv (`1A 45 DF A3`), and quicktime (`ftypqt`, or `moov`/`mdat`), and make
the part builder use it. Consider renaming the helper to something media-neutral.

This helper is used by both `buildUserContent` (user messages) and
`buildToolOutput` (tool results, added in `3146988`).

### 2. `fetch_video` tool

Create `src/tools/impl/fetchVideoTool.ts`, copying `fetchImageTool.ts`: schema
(`source`: http/https URL or absolute local path), download, magic-byte sniff,
size cap, return base64 in `ToolCallResult.images`.

Register it exactly as `fetch_image` is registered:

| File | What to add |
| --- | --- |
| `src/tools/toolNames.ts` | `ToolName` union **and** the `TOOL_NAMES` tuple — both |
| `src/tools/tools.ts` | the schema in the `TOOLS` array and `getToolPrompt()` with the next sequential number |
| `src/tools/toolRegistry.ts` | the registry entry (and any new arg keys) |
| `src/services/repeatCallGuard.ts` | add to `READ_ONLY_TOOLS` only if it is read-only |
| `src/tools/fileTouchRecorder.ts` | decide: `fetch_image` downloads are deliberately not recorded as file touches |
| `src/tools/TOOL_GUIDE.md` | implementation-module list |

Notes that apply to the image tool and must carry over:

- It needs **no approval gate** — only `run_command` and `mcp_call` have one.
  Document the read-only, size-capped profile.
- `fetch_image` has **no size limit in code** (the "10 MB" in CLAUDE.md is
  documentation, not enforcement — only a 60 s timeout exists). A video tool must
  enforce a real byte cap and state it in the schema description and the result text.
- `getToolSystemPrompt(yoloMode, visionSupported)` only offers `fetch_image` when
  `visionSupported !== false`. Gate the video tool the same way.

### 3. Capability gating and the fallback

`src/services/toolMediaCache.ts` (added in `3146988`) already records "this
endpoint rejects media in a tool result". A video needs the same question asked
about a **different** thing: does this endpoint accept a `data:video/*` part at
all? On today's evidence llama.cpp does and most others do not. Options: reuse
`toolMediaCache` (it is keyed per endpoint already), or add a sibling verdict.

`src/services/visionCache.ts` answers a third question again (does the *model*
see images), so do not fold them together.

### 4. Token accounting — needed before the feature is usable

The flat 1024/image charge makes the compaction trigger and the context readout
blind to what a clip costs. A pixel-derived estimate is wanted: `Σ(pixels)/2048`
for video (2-frame temporal merge), `pixels/1024` for an image.

Sites: `src/services/tokenizer.ts:149` (the charge), `src/constants.ts:85`
(the constant), `src/services/tokenCalibration.ts:212` + the `hasImages` flag in
`src/app/api/chat/route.ts` (a request carrying media is never sampled),
`src/services/contextBreakdown.ts` (the Messages slice).

### 5. User upload

The client refuses video **and says nothing**:

- `src/components/ChatInput/ChatInput.tsx` — `AttachmentType` is
  `'image' | 'text' | 'pdf'`; `ACCEPTED_MIME_PREFIXES = ['image/', 'text/']`;
  `isAccepted()` rejects `video/mp4`; `addAttachments` returns silently when
  nothing is accepted; the `<input accept=…>` omits video; drag-drop filters the
  same way.
- `src/app/hooks/useChatStream.ts` — `resolveAttachments` has a PDF branch that
  uploads to `/api/files/upload` and passes the **path**, not the bytes. That is
  the template: video should go by path, never inline base64.
- `src/app/api/files/upload/route.ts` already accepts **any** file up to 500 MB
  and returns a stable `tempPath` under `tmpdir()/locopilot-<uuid>/`. Only the
  client routing is missing.

### 6. If frames-as-images is the chosen fallback

- **Server side**: `ffmpeg` is on this machine (9.1, `/usr/bin/ffmpeg`) but not on
  Windows by default — probe for it and say so. `ffmpeg-static` ships a binary;
  raw `spawn('ffmpeg', […])` avoids a dependency.
- **Client side** (better): `<video>` + `canvas`, or WebCodecs `VideoDecoder` +
  demuxer in a Worker with `OffscreenCanvas`. The clip never leaves the browser;
  only the sampled JPEG frames do.
- Cost: frames-as-images is **exactly 2× the native-video token price** at the
  same resolution and fps, and it loses the model's temporal frame pairing.
- Token ceiling at a 32k window: about 8 s of 2 fps 480p before the compaction
  window kills it.

### 7. Persistence, pruning, `/clear-images`

If media keeps riding in `ChatMessage.images` (the simplest), most of this is
already done. If a separate `videos` field is wanted, these all assume `images`:

- `src/services/history.ts` — `images` column, `messages_staging` (must match),
  `MESSAGE_COLUMNS`, `toMessageRow`, `loadSessionMessages`
- `src/services/textUtils.ts` — `sanitizeChatMessage` copies `images` and **drops
  unknown fields**
- `src/services/wireMessages.ts` — `UI_ONLY_FIELDS`
- `src/services/historyPruning.ts` — a pruned tool result deletes its images
- `src/services/compact/*` — media in the summarised slice is lost (see the
  compaction decision)
- `src/app/api/clear-images/route.ts` + `src/app/hooks/slashCommands/clearImages.ts`
  — the relief valve; a `/clear-videos` would mirror these four files
- `src/services/subagentRuns/store.ts` — saved runs replace images with a note

### 8. Tests and docs

- `tests/fetch-video-tool.test.mjs` (schema, size caps, error strings)
- an adapter test that a `data:video/mp4` part is emitted with the right MIME
- `CLAUDE.md` — the `fetch_image` bullet and the tool list
- `docs/CHANGELOG.md` — a dated entry
- `CONFIRMATIONS.md` — the C-080 entry for the unverified parts

## Decisions needed before building

1. **llama.cpp-only native video, the frames-as-images fallback, or both?** Only
   llama.cpp takes a video today; the frame fallback is worse (2× tokens) but
   works on every provider that takes images.
2. **Upload by path (PDF-style) or inline base64?** Path is strongly indicated:
   the transcript is re-sent every turn and the DB is already 87 % base64.
3. **Token model** — adopt the pixel-derived estimate first, or keep the flat 1024
   and accept the blind spots?
4. **Compaction** — pin media-bearing messages into the preserved window, or let
   a clip be summarised away?
5. **Provider branching** — if native video is wanted beyond llama.cpp, the
   adapter needs per-endpoint shapes (Responses `input_video`, chat `video_url`).

## Open questions / unverified

- llama.cpp's `/v1/responses` video sampling was measured at **1 fps** on this
  build; no flag was found to change it.
- Qwen4's shipped `video_preprocessor_config.json` caps a whole clip at 12,288
  tokens (`longest_edge 25165824`) unless `longest_edge` is raised to 469762048
  (~224k video tokens).
- Whether vLLM's `/v1/responses` accepts video (documented only for chat).
- Whether NVIDIA NIM's Responses endpoint takes an image inside a
  `function_call_output` (the fix's array form) — the same unknown applies to
  OpenRouter and SGLang.
- OpenRouter's chat body cap; the "8 MB" figures found in search were third-party
  sites, not OpenRouter's docs.
- Per-frame JPEG sizes for the frame fallback (480p ≈ 140 kB was an estimate).
