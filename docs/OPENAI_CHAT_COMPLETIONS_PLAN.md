# `/v1/chat/completions` support for the OpenAI-compatible adapter — plan

Status: **proposed** (2026-11-24). Branch: `dev`. No source file was changed
by this document; it is the proposal that Phase 1 onward implements.

## The goal

The OpenAI-compatible adapter speaks **only** the Responses API today
(`/v1/responses`). `grep -rn "chat/completions" src/` returns nothing. We want
it to speak `/v1/chat/completions` as well, chosen **per model**, with
**reasoning and tool calls** both working on whichever endpoint is used.

Two things make this worth doing beyond the feature itself:

- **Reach.** Several providers Locopilot is pointed at do not serve
  `/v1/responses`. From `CONFIRMATIONS.md`: NVIDIA answered `/v1/responses` for
  only ~1 of ~20 candidate models; `llama.cpp` _converts_ Responses requests to
  Chat Completions internally, so `max_output_tokens` may not survive the trip
  (C-001); `vLLM`'s `/v1/responses` output-length field is still unconfirmed
  (C-002).
- **Knobs.** The Responses API defines neither `stop`, `seed`,
  `frequency_penalty` nor `presence_penalty` — but Chat Completions accepts all
  four. The adapter sends all four today anyway (see Phase 1), and a chat
  path would make them legitimate.

## Decisions already taken

### (a) The endpoint is resolved **per model**, learned at runtime

Try `/v1/responses` first. If it does not work for that model, fall back to
`/v1/chat/completions` and **remember that** for a while.

The memory is **in-process only** (nothing is written to the database — the
repo's rule for the window is the same: "Nothing writes the window to the
database"). The key is `(baseUrl, provider, modelName)`, matching the key
shape of `capResolver.ts`, `visionCache.ts` and `samplingParamsCache.ts`.

**Consequence: no new configuration surface.** No new `ProviderConfig` field,
no new provider form field, no `validateProvider` change, no `ProviderConfig`
public projection change. The endpoint is learned, not declared. That is the
single biggest containment win in this plan, and it is why the rip-out at the
end is cheap.

The cost of "learned, not declared" is that there is **no escape hatch**: if a
provider serves both endpoints and `/v1/responses` is broken for a model in a
way that does not look like "unsupported", we will not find the chat path on
our own. A per-provider override is deliberately deferred (Phase 8) and is the
first thing to add if the learned mode misbehaves.

### (b) Reasoning + tools on chat completions → `reasoning_effort: "none"` + a note

**Not** a loud failure. The chat path sends `reasoning_effort: "none"`
explicitly when tools are present, and surfaces a note so the user is not
silently billed for reasoning they cannot see.

Two facts force this, both verified against OpenAI's own migration guide
(<https://developers.openai.com/api/docs/guides/migrate-to-responses>, read
2026-11-24) and recorded in `CONFIRMATIONS.md` C-037:

> "Starting with GPT-5.4, Chat Completions does not support tool calling with
> `reasoning_effort` values other than `none`."

> "GPT-6 Astra and GPT-6.1 Sol require the Responses API for tool calling."

So the Airia gateway's 400 (recorded in `OPENAI_COMPATIBILITY_MIGRATION.md`
section 9) was **not a gateway quirk** — it was OpenAI's constraint
propagating through a gateway. On `/v1/chat/completions` the only legal
tool-calling + reasoning combination from GPT-5.4 onward is
`reasoning_effort: "none"`, i.e. **no reasoning at all**.

**Never merely omit `reasoning_effort`.** A request carrying tools and no
`reasoning_effort` can default to `medium`, which is itself the 400. Send
`"none"` explicitly.

## What this plan deliberately does NOT cover

- **The `openai` 6 → 7 major.** It is gated on the CI Node floor (C-036) and
  is not needed for this feature. Stay on 6.49.0.
- **Adopting the Vercel AI SDK.** It would not solve the reasoning half (its
  `openai.chat()` path reads no reasoning field at all) and would change the
  `ToolCall.arguments` shape through the whole history/compaction stack. See
  "Why not a library" below.
- **Hosted/built-in tools** (`web_search`, `file_search`, `code_interpreter`,
  `mcp`, `image_generation`). Chat Completions cannot use OpenAI-hosted tools
  natively; Locopilot implements its own tools, so this costs nothing here.
- **Encrypted reasoning items / `store: false` continuity.** Responses-only.
- **Persisting the endpoint choice.** In-memory only, per decision (a).

## Why not a library

The strongest candidate is the Vercel AI SDK (`ai` + `@ai-sdk/openai`), which
does expose both surfaces on one provider (`openai.responses(...)` and
`openai.chat(...)`) and supports arbitrary base URLs. Measured against this
goal:

- `@ai-sdk/openai`'s **chat** path sends `reasoning_effort` but its response
  converter reads **only** `message.content`, `.refusal`, `.tool_calls` and
  `.annotations` — it never reads a reasoning field. Its `type: "reasoning"`
  content parts exist only on the Responses path.
- `@ai-sdk/openai-compatible` _does_ read `reasoning_content ?? reasoning` on
  the chat path (verified in the published bundle) — but that is 2 of the 4
  conventions in the wild (no `reasoning_details`, no `<think>` tags), and it
  would not change the fundamental problem: **OpenAI's chat/completions API
  does not return reasoning text at all**, so no library can conjure it.

Adopting it would mean re-implementing Locopilot's retry layer, sampling and
vision caches, 400 dump, `stripDescriptions` (Airia's gateway), token
accounting and tool-schema conversion against a `LanguageModelV4` contract,
and changing the `ToolCall.arguments` shape from a parsed object to a string
through the whole `ToolCall` / history / compaction stack. Estimate **6–10
days** — more than building the feature, for less on the actual open question.

The right answer is **a second, small adapter inside the existing structure**,
written so it can be deleted.

---

# Phases

Each phase is small and ends in something reviewable. "Decision needed"
marks the points that need the owner.

## Phase 1 — Fix the existing Responses adapter

**Status: DONE (2026-11-24).** Six commits, one per item below. Every item was
checked against the bug it fixes: the fix was reverted and the new test was
confirmed to fail, then restored.

| Item | What                                                               | Commit    |
| ---- | ------------------------------------------------------------------ | --------- |
| 1.1  | Stop sending the sampling params the Responses API does not define | `717e48b` |
| 1.2  | One request per retry attempt, and retry dropped connections       | `ad40e22` |
| 1.3  | Record a tool call the adapter cannot identify                     | `af9ca38` |
| 1.4  | Stop writing to the console on the adapter's hot paths             | `d1fbfde` |
| 1.5  | Read the raw reasoning text, not only the summary                  | `cff3523` |
| 1.6  | Remove the dead root-level debug-dump ignore rule                  | `59bb968` |

These are real defects found while scoping this work, all verified against the
installed SDK and the repo's own source. **No API-shape change**, so this
phase is safe on its own and is worth landing even if the chat work is
abandoned.

**One correction while implementing:** item 1.6 was written as "delete the
stale `debug_400_payload.json` at the repository root", on the assumption it
was committed cruft. It is not — it was gitignored and untracked. The real
finding was the dead `/debug_*.json` ignore rule itself, which was masking a
regression of the dump relocation. The plan records the correction below.

### 1.1 Stop sending four parameters the Responses API does not define

`applySupportedSamplingParams`
(`src/services/adapters/openaiCompatibleAdapter.ts:973-990`) writes every name
in `SUPPORTED_SAMPLING_PARAMS` (`:957-965`) onto the payload through an
untyped cast:

```ts
(payload as Record<string, unknown>)[param] = value;
```

The registry has seven names. Extracting the fields of
`ResponseCreateParamsBase` from the installed `openai` 6.49.0
(`node_modules/openai/resources/responses/responses.d.ts`) gives `background,
context_management, conversation, include, input, instructions,
max_output_tokens, metadata, model, moderation, parallel_tool_calls,
previous_response_id, prompt, prompt_cache_key, prompt_cache_options,
prompt_cache_retention, reasoning, safety_identifier, service_tier, store,
stream, stream_options, temperature, text, tool_choice, tools, top_logprobs,
top_p, truncation, user`.

`temperature` and `top_p` are present. **`frequency_penalty`,
`presence_penalty`, `seed`, `stop` and `logit_bias` are not.** The
`as Record<string, unknown>` cast is exactly what hides the type error.

**Fix:** split the registry per endpoint. The Responses path keeps
`temperature` and `top_p`; the chat path (Phase 2) keeps all seven. The
reactive discovery (`parseUnsupportedParamFromError` →
`recordDiscoveredUnsupportedParam`) stays as the safety net.

**Also fix here:** the same function is the reason the Ollama adapter shares
the names — `params.options.*` is Ollama's shape, and the Ollama adapter
accepts all of them. The split must not narrow Ollama.

### 1.2 Pin the SDK's own retry layer, and retry connection errors

`buildClient` (`:72-82`) never sets `maxRetries`, so the SDK default of **2**
applies (`node_modules/openai/client.js:173`). That sits _underneath_ the
adapter's `withRetryAround` (`:1730-1784`, default `maxAttempts: 3`), so a
persistently-429ing endpoint sees **up to 9 upstream requests**.

Meanwhile `isAdapterRetryableError` (`:1679-1684`) matches on a **numeric
`.status` only**, and `OpenAI.APIConnectionError` carries `status: undefined`
(`node_modules/openai/core/error.js:78-86`) — so a dropped connection gets
**no adapter-level retry** at all.

The repo's shared classifier (`src/services/retryable.ts:50`) does **not**
catch it either, which is worth stating precisely because it is the trap:

- `err.status` is `undefined` → the status branch misses.
- `err.code` is **not** set — the SDK puts the underlying network error on
  `err.cause` (`error.js:41`, `super(undefined, undefined, message, undefined)`
  then `this.cause = cause`), and it is `err.cause.code` that would carry
  `ECONNRESET` / `UND_ERR_SOCKET`.
- `err.message` is the SDK's generic `'Connection error.'`, which matches
  neither `'fetch failed'` nor `'network timeout'` — the two substrings
  `hasRetryableMessage` looks for (`retryable.ts:40-42`).

So the shared classifier misses `APIConnectionError` at every branch, and the
adapter's own misses it too.

**Fix:** set `maxRetries: 0` on the client so the adapter's layer is the only
one, and make the adapter's classifier see the real cause. The smallest
correct change is to unwrap `err.cause` before classifying — check the
cause's `.code` and `.message` as well as the wrapper's — and to treat
`OpenAI.APIConnectionError` / `APIConnectionTimeoutError` as retryable.
Reuse `isRetryableNetworkCode` and `hasRetryableMessage` from
`src/services/retryable.ts` rather than re-listing the codes.

> **Decision needed (1.2) — RESOLVED 2026-11-24:** setting `maxRetries: 0`
> changes the retry count from 9 to 3 for a 429 storm. That is the intent (the
> adapter layer is configurable via the `retry` block in `config.json`; the
> SDK's was not), but it is a behaviour change and should be agreed.
> **Decision: done** — the change is in `ad40e22`, the new effective count is
> recorded in `docs/CHANGELOG.md`, and `tests/openai-adapter-retry.test.mjs`
> pins it (it asserts the count equals the adapter's CONFIGURED attempt count,
> read from the same config the adapter reads). Reverting the fix takes the
> count back to 9, which is how the test was checked.

### 1.3 Surface dropped tool calls instead of dropping them silently

`finalizeToolCalls` (`:580-607`) skips any accumulated entry lacking a
`call_id` or a `name`:

```ts
if (!partial.call_id || !partial.name) continue;
```

The model produced a tool call; the adapter discards it with no log. **Fix:**
emit a `debugLog.diagnostic` naming the index and what was missing.

This is more likely than it looks: `ResponseFunctionCallArgumentsDeltaEvent`
carries only `delta`, `item_id` and `output_index` — **no `call_id`, no
`name`** (verified in `node_modules/openai/resources/responses/responses.d.ts`
around line 2457). So the `fcEvent.call_id` / `fcEvent.name` reads at
`:721-722` are duck-typed gateway extensions, and on a spec-compliant server
the identity arrives only via `response.output_item.done` (`:727-743`).
`response.output_item.added` is not handled at all.

### 1.4 Replace the unconditional `console.warn` with `debugLog`

`:1104-1106` prints the whole reasoning payload on **every** reasoning-bearing
request, ungated — unlike everything else in the file, which routes through
`debugLog`.

### 1.5 Read the reasoning `content` as well as the `summary`

`extractReasoningText` (`:482-485`) reads only `reasoningItem.summary[].text`.
`ResponseReasoningItem` carries three carriers: `summary[]`, `content[]` (raw
reasoning text) and `encrypted_content`. The streaming path already handles
both (`response.reasoning_text.delta` and
`response.reasoning_summary_text.delta`, `:667-683`); the non-streaming path
does not. **Fix:** fall back to `content[]`.

### 1.6 Remove the dead root-level debug-dump ignore rule

> **Corrected 2026-11-24, while implementing.** This was originally written as
> "delete the stale `debug_400_payload.json` at the repository root". That was
> wrong on one point: the file is **gitignored and untracked**, not committed
> cruft — `.gitignore` had a `/debug_*.json` rule covering it. So there is no
> tracked file to delete, and the real finding is the rule itself.

The adapter's dumps moved to `logs/debug-dumps/` (commit `95d0c3f`), which the
`logs` rule already ignores. The `/debug_*.json` rule for the repository ROOT
is left over from before that move, and it is dead: the only writer,
`writeDebugDump`, writes to `logs/debug-dumps/`.

**Fix:** remove the root rule, and delete the local leftover file. The rule
also _masked a regression_ of the relocation — a dump landing in the root
again would have been silently ignored instead of showing up in `git status`.

**Phase 1 exit:** `npm test`, `npx tsc --noEmit`, `npx eslint . --max-warnings
0`, `npx prettier --check .`. Estimated **0.5 day**.

## Phase 2 — The chat/completions transport, unwired

New code only. **Nothing in the live path changes**, so this phase is
reversible by deleting a directory.

Create `src/services/adapters/openaiChat/`:

| File                        | Responsibility                                                           |
| --------------------------- | ------------------------------------------------------------------------ |
| `chatProjection.ts`         | `ChatMessage[]` → chat `messages[]`; tools → the nested `function` shape |
| `chatPayload.ts`            | `ChatParams` → the request body (reasoning negotiation lives here)       |
| `chatStream.ts`             | `ChatCompletionChunk` → `ChatApiResponse` chunks                         |
| `reasoningReader.ts`        | the duck-typed reasoning extraction (Phase 5)                            |
| `endpointResolver.ts`       | the per-model resolution + TTL cache (Phase 3)                           |
| `chatCompletionsAdapter.ts` | the `LlmAdapter`-shaped entry point                                      |

The projection is the inverse of `toResponseInputItems`
(`openaiCompatibleAdapter.ts:303-446`):

| Internal `ChatMessage`      | Chat Completions wire form                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------- |
| `role: 'system'`            | `{ role: 'system', content }` (not `instructions` — Chat has no such member)                      |
| `role: 'user'` (+ `images`) | `{ role: 'user', content: [{type:'text'}, {type:'image_url', image_url:{url}}] }`                 |
| `role: 'assistant'`         | `{ role: 'assistant', content, tool_calls: [{id, type:'function', function:{name, arguments}}] }` |
| `role: 'tool'`              | `{ role: 'tool', content, tool_call_id }`                                                         |

Notes that must not be lost:

- The internal `ToolCall.function.arguments` is a **parsed object**
  (`src/services/adapters/llmAdapter.ts:44-50`); Chat Completions wants a
  **JSON string**. Parse/serialise at the adapter boundary.
- `tool_call_id` is the Chat-side name for the Responses-side `call_id`. The
  existing pairing logic (`findOriginatingAssistant` `:271-290`,
  `toolCallFallbackId` `:255-257`) is reusable as-is.
- The old pre-SDK implementation is a reference for this exact shape:
  `git show 907da63^:src/services/adapters/openaiCompatibleAdapter.ts` —
  `toOpenAIMessages` (172 lines), `buildChatPayload` (103), `toChatApiResponse`
  (37), `finalizeToolCalls` (34). **Do not revive its hand-rolled SSE parser**
  (403 lines); use the SDK's `Stream<ChatCompletionChunk>` instead (~120
  lines).
- Chat Completions wants the **flat** tool shape
  `{type:'function', function:{name, description, parameters}}` — which is
  exactly the `ToolDefinition` shape the internal `ToolCall` type already
  uses (`llmAdapter.ts:52-67`), so `params.tools` passes through unchanged.
- `stripDescriptions()` (`:179-181`, with the context-aware walker
  `stripDescriptionsImpl` at `:183-201`) must still run: Airia's gateway
  rejects
  nested `description` keys on **both** endpoints.
- Usage arrives in the **final chunk with an empty `choices` array**, and only
  if the request sent `stream_options: { include_usage: true }`. A consumer
  that stops at the first `finish_reason` chunk silently loses the token
  counts — Locopilot's authoritative stats depend on them.
- `maxOutputTokens` maps to **`max_completion_tokens`**, never `max_tokens`
  (deprecated, and a 400 on o-series/GPT-5+).

**Phase 2 exit:** unit tests for the projection, the payload and the stream
normaliser, in the repo's Jest style (`tests/openai-chat-*.test.mjs`), run
against fixtures. Estimated **1 day**.

## Phase 3 — Per-model endpoint resolution and its cache

`src/services/adapters/openaiChat/endpointResolver.ts`, following the shape of
`src/services/capResolver.ts` / `visionCache.ts` / `samplingParamsCache.ts`:
a named registry, a NUL-separated `(baseUrl, provider, modelName)` key, a
tri-state verdict with a `source` tag, a TTL, and an `invalidate*Cache()`
helper.

**TTL: 1 hour** (a constant, `ENDPOINT_CACHE_TTL_MS`).

> **Decision needed (3):** the TTL. The repo's other capability caches use 5
> minutes. That is too short here: a chat-only provider would emit a 404
> probe every 5 minutes, forever, and each one is a wasted round trip and a
> line in the error log. Endpoint support is a property of the server build
> and changes only when the server is upgraded — so a long TTL is right, and
> the invalidation hook covers the upgrade case. 1 hour is the proposal;
> 24 hours is defensible too. _Recommendation: 1 hour, and invalidate
> explicitly on a provider or model change._

**Detection signals** — the resolver must recognise both:

1. **Status-based.** HTTP `404` on `/v1/responses` is the classic signal (the
   recorded NVIDIA case answers `404 page not found`). Also `405` and `501`.
2. **Shape-based.** A server may answer a `/v1/responses` request with a Chat
   Completions body. The AI SDK ships a usable heuristic for exactly this:
   a chunk with a `choices` array and no `type` field is a Chat Completions
   chunk. The OpenAI SDK's own Responses stream parser will hand such a chunk
   to the adapter's `switch (event.type)`, where `type` is `undefined` and the
   chunk is **silently ignored** — so without this check the turn would come
   back empty rather than failing loudly.

Both signals are learned, not configured.

**Phase 3 exit:** unit tests for the cache (TTL expiry, key independence,
invalidation, discovery-beats-stale-entry) mirroring
`tests/vision-cache.test.mjs` and `tests/sampling-params-cache.test.mjs`.
Estimated **0.5 day**.

## Phase 4 — Wire it in: responses first, chat on fallback

**The seam is one file.** `openaiCompatibleAdapter.ts` consults the resolver
before building a request, and delegates to the chat adapter when the
resolved endpoint says so:

```
sendOpenAICompatibleChat / sendOpenAICompatibleChatStream
  └─ endpoint = await resolveEndpoint(ctx, params.model)
       ├─ 'responses'           → the existing path, unchanged
       └─ 'chat-completions'    → chatCompletionsAdapter
```

and, on the responses path, a failed attempt falls back once:

```
try   → responses
catch → if (isEndpointUnsupported(err)) { remember 'chat-completions'; retry via chat }
       else throw
```

**The fallback is PRE-STREAM ONLY.** Once a chunk has been yielded to the
consumer, a retry cannot be transparent — the route's `clear_assistant` removes
the last _committed_ assistant message, not the in-flight partial. This is the
same constraint the existing retry layer already documents
(`openaiCompatibleAdapter.ts:1610-1623`). A mid-stream failure on the chat path
is the route's existing fallback loop's problem.

The `withRetryAround` wrapper must wrap the chat call too, not just
`client.responses.create`.

**Phase 4 exit:** the existing suite passes unchanged; a new test drives a
fake server that 404s `/v1/responses` and serves `/v1/chat/completions`, and
asserts the turn completes on the chat path and that the second turn goes
straight to chat. Estimated **0.5 day**.

## Phase 5 — Reasoning on chat completions

### 5.1 The reader

There is **no standard**; four conventions are in the wild (recorded in
`CONFIRMATIONS.md` C-038):

| Convention                          | Used by                                      | Where                                                                                                  |
| ----------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `reasoning_content` (string)        | DeepSeek (native)                            | `message.reasoning_content` / `delta.reasoning_content`                                                |
| `reasoning` (string)                | OpenRouter                                   | `message.reasoning` / `delta.reasoning`                                                                |
| `reasoning_details` (array)         | OpenRouter                                   | `message.reasoning_details[]` — entries `reasoning.text` / `reasoning.summary` / `reasoning.encrypted` |
| `<think>…</think>` inside `content` | Ollama, llama.cpp, vLLM `--reasoning-format` | inside `delta.content` — **pollutes the visible answer**                                               |

`reasoningReader.ts` reads the first three, in that order, from both the
non-streaming `message` and the streaming `delta`. `<think>` stripping is a
**separate, opt-in** heuristic — it must never be automatic, because stripping
the wrong thing removes visible text.

Whatever it reads is folded into `ChatMessage.thinking`, the one reasoning
channel the repo already has (`llmAdapter.ts:78`), which flows adapter → SSE
`thinking` event → `messages.thinking` column → the UI's "Show reasoning"
toggle. **No new plumbing is needed downstream.**

### 5.2 The tools + reasoning negotiation, and the note

When the chat path is used **and** tools are present **and** the user had
reasoning enabled (`params.reasoningEffort` set to something other than
`off`/`none`), the chat path sends **`reasoning_effort: "none"`** — never
merely omitting it — and raises a note.

**The note needs a channel from the adapter to the UI.** The cleanest one is a
new **optional** field on the shared contract:

```ts
// src/services/adapters/llmAdapter.ts — ChatApiResponse (currently :111-123)
notice?: string;
```

The chain, end to end:

1. **Adapter** — the chat adapter sets `notice` on the final chunk, when (and
   only when) it had to drop reasoning because tools were present.
2. **Route** (`src/app/api/chat/route.ts`) — the chunk loop reads
   `chunk.notice` and puts it on the **`done`** event, which already carries
   the turn's summary (`content`, `thinking`, `tokenStats`, `doneReason`).
   The `done` payload type gains `notice?: string`
   (`src/types/sse.ts`).
3. **Client** (`src/app/lib/sseRouting.ts`, `case 'done'`) — when
   `data.notice` is present, push
   `ADD_MESSAGE { role: 'system', content: data.notice }`, scoped to the
   session that owns the `done`. That is the same pattern the compaction
   warning already uses (`sseRouting.ts:500-506`), so the note renders as a
   **system bubble in the transcript**.

The `notice` field on `ChatApiResponse` is generic — any adapter can raise one
— and it is **not** chat-specific, so it survives a rip-out.

Suggested wording:

> ⚠️ Reasoning was disabled for this turn — this model's chat/completions
> endpoint does not allow tool calls with reasoning enabled.

The note must be emitted **once per turn**, and only when reasoning was
actually requested (so a turn with reasoning off never shows it).

> **Decision needed (5.2):** the wording above, and whether the note should be
> a transcript bubble (as proposed) or a status-line line. The bubble is
> louder and persists in the scrollback; the status line is quieter and does
> not. _Recommendation: the bubble — a billing-relevant downgrade that is not
> visible in the scrollback is the failure mode this is meant to prevent._

### 5.3 The DeepSeek replay trap

DeepSeek's native chat API returns `reasoning_content` and **requires it to
be sent back** once a tool call occurs, or it answers HTTP 400: _"The
`reasoning_content` in the thinking mode must be passed back to the API."_
(only when the request carries `tools`).

OpenRouter renames the same field to `reasoning` — so a client that replays
the name it _received_ gets a 400 against a DeepSeek backend behind OpenRouter.
**Replay the name the destination expects.**

So the chat path must echo the assistant's reasoning back inside the assistant
message. The Responses path does not have to (the server keeps the item).
The internal `ChatMessage.thinking` field already carries it.

**This is a per-destination field name, not a per-destination value**, so it
needs a small amount of provider knowledge: a mapping from the reasoning
convention in use to the field name to replay under. Start with the two known
names and make it a single table.

**Phase 5 exit:** unit tests for the reader against each convention's
fixture, for the negotiation (tools present + reasoning on → `none` + a
notice; no tools → the requested effort), and for the replay field name.
Estimated **0.75 day**.

## Phase 6 — Provider-specific request shapes

OpenRouter does **not** take the flat `reasoning_effort` on chat completions.
It takes a top-level `reasoning` **object**:

```jsonc
{ "reasoning": { "effort": "high", "max_tokens": 2000, "enabled": true, "exclude": true } }
```

`effort` takes `max | xhigh | high | medium | low | minimal | none`;
`max_tokens` is an alternative to `effort` (use one or the other, not both);
`exclude: true` suppresses the returned trace but the tokens are still billed.

So "reasoning enabled" on chat completions is really **four request shapes**
(OpenAI flat, OpenRouter object, DeepSeek replay, local `<think>`), not one.

> **Decision needed (6):** how much provider-specific shape knowledge to
> build now.
>
> - **Option A (recommended):** implement the OpenAI flat shape only, plus a
>   table of per-provider overrides for the reasoning _request_ shape
>   (OpenRouter) and the reasoning _replay_ field name (DeepSeek). ~0.5 day.
> - **Option B:** a general "provider profile" concept (request shape +
>   reasoning field names + replay field name), which is the right long-term
>   shape but is a bigger abstraction than this feature needs. ~1.5 days.
>
> Either way the profile lives inside `openaiChat/` and is removed with it.

**Phase 6 exit:** tests per shape. Estimated **0.5 day** (Option A).

## Phase 7 — Containment check and the rip-out procedure

The whole point of the layout is that "chat completions support is no longer
useful" is a **delete**, not a refactor.

### The rip-out list — every file outside `openaiChat/` that changes

| File                                               | Change                                     | Rip-out            |
| -------------------------------------------------- | ------------------------------------------ | ------------------ |
| `src/services/adapters/openaiCompatibleAdapter.ts` | the resolver consult + the fallback branch | revert             |
| `src/services/adapters/llmAdapter.ts`              | `notice?: string` on `ChatApiResponse`     | **keep** (generic) |
| `src/types/sse.ts`                                 | `notice?: string` on the `done` payload    | revert             |
| `src/app/api/chat/route.ts`                        | carry the `notice` onto the `done` event   | revert             |
| `src/app/lib/sseRouting.ts`                        | the `notice` → transcript bubble           | revert             |
| `tests/openai-chat-*.test.mjs`                     | the new suites                             | delete             |
| `src/services/adapters/openaiChat/`                | everything new                             | **delete**         |

**Not changed at all** — and this is the design goal:

- `src/services/adapters/llmAdapter.ts` (`ChatMessage`, `ChatParams`,
  `LlmAdapter`) — no new context field, because the endpoint is learned per
  model, not carried in the request.
- `src/services/llm.ts` — no new adapter kind, no change to
  `selectLlmAdapter`.
- `src/services/providerResolver.ts` — no change.
- `src/services/providerValidation.ts` — no new `ProviderConfig` field, so the
  whitelist is untouched.
- `src/app/api/providers/route.ts` — no new form field.
- `src/types/chatConfig.ts` — no new config key.
- `src/app/api/config/route.ts` — no new `KNOWN_TOP_KEYS` entry.
- The provider UI (`ProviderSection.tsx`, `AddProviderDialog.tsx`) — untouched.
- The tool registry, the SSE contract, the compaction pipeline, the UI — all
  untouched.

### The procedure

```bash
rm -rf src/services/adapters/openaiChat
rm -f  tests/openai-chat-*.test.mjs
# then revert the four marked cells above
npm test && npx tsc --noEmit && npx eslint . --max-warnings 0
```

**Phase 7 exit:** actually perform the rip-out on a scratch branch, confirm
the suite is green, and record the result in the plan. A containment claim
that has never been executed is a claim, not a fact. Estimated **0.25 day**.

## Phase 8 — Optional escape hatch (deferred)

A per-provider override in `config.json` to force chat completions for a
provider whose `/v1/responses` is broken in a way the detection does not
recognise. Deferred because decision (a) chose "learned, not declared", and
because it is the first thing to add if the learned mode misbehaves — but it
_is_ the one place the chat feature would touch the config layer, so it is
listed last and kept small: one optional `ProviderConfig` field, one
`validateProvider` entry, one `toPublicProvider` entry, one form field.

Estimated **0.5 day**, and it is the only phase that touches the config
surface at all.

---

## Verification plan

This is what closes `CONFIRMATIONS.md` C-037 and C-038. Both already carry
copy-pasteable recipes; they need running.

### Per provider (the remaining part of C-037)

For each provider, POST to `<baseUrl>/v1/chat/completions` with **both** a
trivial `tools` array **and** `reasoning_effort: "medium"`, then again
**without** `reasoning_effort` as a control (so a 400 for another reason is
not misread as a rejection of the combination):

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"<model>","messages":[{"role":"user","content":"hi"}],"reasoning_effort":"medium","tools":[{"type":"function","function":{"name":"ping","description":"ping","parameters":{"type":"object","properties":{}}}}]}'
```

Providers: OpenAI (a `gpt-5`-family model), OpenRouter, NVIDIA NIM, DeepSeek,
a local vLLM, a local llama.cpp. **OpenRouter must be tested with ITS request
shape** (the `reasoning` object), not OpenAI's flat `reasoning_effort`.

### Per provider (the remaining part of C-038)

Stream a reasoning model and record which key holds the reasoning text,
whether it is per-delta or final-only, whether `<think>` tags appear inside
`delta.content`, and whether `usage.completion_tokens_details.reasoning_tokens`
is present. C-038 already has the recipe.

### The keys

`config.json` holds the provider keys. **Never record them here.** These calls
cost money, so they need the owner's go-ahead.

## Effort summary

| Phase                                             | Estimate     |
| ------------------------------------------------- | ------------ |
| 1 — Responses adapter fixes                       | 0.5 d        |
| 2 — chat transport, unwired                       | 1.0 d        |
| 3 — endpoint resolution + cache                   | 0.5 d        |
| 4 — wiring + fallback                             | 0.5 d        |
| 5 — reasoning on chat (reader, negotiation, note) | 0.75 d       |
| 6 — provider-specific request shapes (Option A)   | 0.5 d        |
| 7 — containment check + rip-out proof             | 0.25 d       |
| **Total**                                         | **≈ 4 days** |

Phase 8 (the escape hatch) adds 0.5 d and is not in the total.

The **feature without the fallback machinery** — Phase 2 alone, a working
chat/completions adapter that nothing calls yet — is **1 day**, and it is the
part that carries all the risk of the wire format. If the budget is tight,
stop after Phase 2 and the feature is still available behind a one-line
switch.

## Cross-references

- `CONFIRMATIONS.md` **C-037** — partly answered: OpenAI's own rule is
  confirmed; the per-provider live check is open.
- `CONFIRMATIONS.md` **C-038** — partly answered: the SDK-side half is
  confirmed (no typed reasoning on a chat completion, on 6.49.0 or 7.63.0);
  the provider-side half is open.
- `CONFIRMATIONS.md` — the 2026-11-24 _Confirmed_ entry on the four sampling
  parameters the Responses path sends and should not (Phase 1.1).
- `OPENAI_COMPATIBILITY_MIGRATION.md` section 9 — the historical Airia 400 and
  the pre-SDK chat/completions implementation.
- `git show 907da63^:src/services/adapters/openaiCompatibleAdapter.ts` — the
  deleted chat/completions implementation, a reference for the wire shape.
