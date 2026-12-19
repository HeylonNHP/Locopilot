# Responses API defects — plan

Status: **proposed** (2026-11-24). Branch: `dev`. No source file has been
changed by this document.

Update 2026-12-19: parts of A1 and A2 are done. `response.failed` and
`response.incomplete` now set the stop reason and token counts, and
`max_output_tokens` is reported as `length`. Still open: a failed response is
reported as `error`, not raised; the `error` event is unhandled; and the chat
route still drops `content_filter` and `error`.

Companion to `docs/OPENAI_CHAT_COMPLETIONS_PLAN.md`, which plans the
**`/v1/chat/completions`** endpoint. This document is about the endpoint
Locopilot already uses: **`/v1/responses`**.

## The goal

Every defect here is in the OpenAI-compatible adapter's handling of the
Responses API — the transport Locopilot already depends on. They were found
by auditing that transport against the installed SDK's own types and
doc-comments, and against OpenAI's published contract.

Most are **silent**: the turn completes, the app believes it succeeded, and
the user is shown an empty or subtly wrong result. A provider-side failure
looks like a normal short answer. A tool-result image never reaches the
model. A truncated reply is presented as a complete one.

## How this was found

Three independent audits, cross-checked against each other and against
first-hand reading of the installed SDK (`openai@6.49.0`):

1. **Spec compliance** — every `ResponseStreamEvent` variant in the SDK's
   53-member union, checked against the adapter's `switch (event.type)`.
2. **App-side consumption** — the round trip from the adapter's output
   through the chat route, SQLite, and the compaction pipeline.
3. **Published contract** — OpenAI's own API reference and guides, for the
   parts the SDK's types do not state (notably the `store` default).

Where an audit's claim was load-bearing, it was re-verified directly
against `node_modules/openai` rather than taken on trust.

## The evidence rule

Each defect carries one of three labels, and the plan will not blur them:

| Label        | Meaning                                                                                                                                 |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| **PROVEN**   | Provable by reading Locopilot's code and the installed SDK's types. The defect is in Locopilot.                                         |
| **PLATFORM** | An API behaviour that comes from OpenAI's published documentation, not from the SDK's types. The SDK often documents no default at all. |
| **LIVE**     | A provider-side consequence that only a real request can settle.                                                                        |

Anything marked LIVE gets an entry in `CONFIRMATIONS.md` with a recipe, per
the repo's discipline.

---

# The defects

## Group A — A failed turn is presented as a successful one

These four share a shape: the upstream tells Locopilot something went wrong,
the adapter drops it, and the app reports a clean completion.

### A1 — `response.failed`, `response.incomplete` and `error` are discarded

**PROVEN.** The SDK defines three terminal/failure events:

```ts
// node_modules/openai/resources/responses/responses.d.ts
export interface ResponseFailedEvent {
  response: Response;
  sequence_number: number;
  type: 'response.failed';
}
export interface ResponseIncompleteEvent {
  response: Response;
  sequence_number: number;
  type: 'response.incomplete';
}
export interface ResponseErrorEvent {
  code: string | null;
  message: string;
  param: string | null;
  sequence_number: number;
  type: 'error';
}
```

Note the third one's type string is **`'error'`** — top-level, not
`response.error`.

All three fall into the adapter's `default:` branch. The adapter assigns
`finalResponse` in exactly one place — the `response.completed` case — so
after a `response.failed` or `response.incomplete`, `finalResponse` stays
`null`. The terminal chunk is then emitted with `done: true`, **no
`done_reason` and no usage**.

The information is not merely mis-handled: `ResponseFailedEvent` and
`ResponseIncompleteEvent` both carry the **full `Response` object**, with
its `status`, `error`, `incomplete_details` and `usage`.

**What the user sees:** the provider's error message never reaches the UI;
the turn reports `doneReason: 'stop'`; the empty-response recovery fires
and can inject up to three _"Your last response was empty"_ nudges.

**Fix:** handle the three events. `response.failed` should raise the
upstream error rather than complete the turn; `response.incomplete` should
supply the `done_reason` (see A2); `error` should be logged and raised.

### A2 — the `done_reason` vocabulary mismatch: one root cause, three failures

**PROVEN.** The Responses API renamed truncation. Chat Completions reported
it as `finish_reason: 'length'`; Responses reports it as
`incomplete_details.reason`, whose only values are:

```ts
// responses.d.ts:999-1003
interface IncompleteDetails {
  /** The reason why the response is incomplete. */
  reason?: 'max_output_tokens' | 'content_filter';
}
```

The adapter passes the API's value straight through:

```ts
// openaiCompatibleAdapter.ts
doneReason = response.incomplete_details?.reason || 'length'; // → 'max_output_tokens' | 'content_filter'
```

The route then filters it through its own vocabulary:

```ts
// src/app/api/chat/route.ts:2131-2136
lastDoneReason =
  typeof chunk.done_reason === 'string' && VALID_DONE_REASONS.has(chunk.done_reason)
    ? (chunk.done_reason as DoneReason)
    : undefined;
// VALID_DONE_REASONS = ['stop', 'length', 'load', 'unload']
```

`'max_output_tokens'`, `'content_filter'` and the adapter's `'error'` are
all filtered out to `undefined`. Three consequences:

1. **The truncation notice can never fire on the Responses path.**
   `src/app/page.tsx:242` renders _"⚠ Response truncated — the model hit its
   output-token limit"_ only when `lastDoneReason === 'length'`.
2. **A truncated response is treated as complete.** The mermaid-recovery
   gate at `route.ts:2899` is guarded by `lastDoneReason !== 'length'`, so a
   response cut off mid-fence is validated and **the whole turn is retried**,
   asking the model again for something it already answered.
3. **A failed response is reported as a success.** The `done` event sends
   `doneReason: lastDoneReason && lastDoneReason !== 'unknown' ? lastDoneReason : 'stop'`.

**This is a regression from the Responses switch.** The pre-SDK adapter did
`done_reason: choice.finish_reason`, and OpenAI's `finish_reason` for
truncation is literally `'length'` — so the notice _worked_ before the
migration.

**Fix:** translate at the adapter boundary, where the API's vocabulary is
known: `'max_output_tokens'` → `'length'`; `'content_filter'` → a distinct
reason (the app's `DoneReason` union needs one, or it must degrade to
`'length'` and be logged); `'error'` → raise rather than map.

### A3 — a refusal is swallowed

**PROVEN.** `ResponseRefusalDeltaEvent` carries `delta` (the refusal text)
and `ResponseRefusalDoneEvent` carries `refusal`; both are unhandled. The
non-streaming path is equally silent — `extractMessageText` filters to
`output_text` parts only, so `ResponseOutputRefusal` parts are dropped:

```ts
// openaiCompatibleAdapter.ts:487-494
return outputMessage.content
  .filter((part) => part.type === 'output_text') // ← refusal parts dropped
  .map((part) => (part as { text: string }).text)
  .join('');
```

**What the user sees:** the model declines and explains why; the user sees an
empty bubble (or, in the streaming case, three empty-response-recovery
retries).

### A4 — the adapter is blind to the API's failure vocabulary

**PROVEN.** The `default:` branch's only diagnostic is gated on
`type.includes('reasoning')`. The SDK defines **54** distinct event type
strings; the adapter handles **10**. Of the **44** unhandled types, the
number whose name contains `"reasoning"` is:

```
0
```

The gate cannot fire for any event the SDK actually defines. The adapter's
event-classification logic has never once reported an event it did not
understand — including every failure event the API defines.

**Fix:** log the event type for every unhandled event, at a level that can
be turned up, rather than gating on a substring that matches nothing.

---

## Group B — Data silently lost

### B1 — tool-result images never reach the model

**PROVEN.** The API explicitly supports a structured tool output:

```ts
// responses.d.ts:3394-3406
interface FunctionCallOutput {
    call_id: string;
    /** Text, image, or file output of the function tool call. */
    output: string | ResponsesAPI.ResponseFunctionCallOutputItemList;
    type: 'function_call_output';
    ...
}
// ResponseFunctionCallOutputItemList = Array<ResponseInputTextContent | ResponseInputImageContent | ResponseInputFileContent>
```

Locopilot always sends the degenerate form:

```ts
// openaiCompatibleAdapter.ts:444-448
const toolOutput: ResponseInputItem.FunctionCallOutput = {
  call_id: callId,
  output: msg.content || '', // ← images dropped
  type: 'function_call_output',
};
```

The images exist — they are produced by the tool, attached by the route and
persisted — but only the **user** message path builds `input_image` parts
(`openaiCompatibleAdapter.ts:225-248`):

```ts
// src/tools/impl/fetchImageTool.ts:155
images: [image.base64],
// src/app/api/chat/route.ts:2768-2769
if (result.images && result.images.length > 0) { toolMessage.images = result.images; }
```

**What the user sees:** `fetch_image` returns the text stub _"The image has
been attached and is now visible to you"_ — and the model never receives the
image. It is told the image is there, then on the next turn it has no image
and no way to know why. The tool is silently useless for its stated purpose
on this provider path. This is not a "vision not supported" case: the
images are in memory and in the database and are simply not put on the wire.

### B2 — tool-call identity rests on a single event

**PROVEN.** The SDK's delta event carries **no** identity:

```ts
// responses.d.ts:2457-2480
export interface ResponseFunctionCallArgumentsDeltaEvent {
  delta: string;
  item_id: string;
  output_index: number;
  sequence_number: number;
  type: 'response.function_call_arguments.delta';
}
```

But there are **three** identity sources, and the adapter uses one:

| Event                                    | Carries                                                                 | Handled?                  |
| ---------------------------------------- | ----------------------------------------------------------------------- | ------------------------- |
| `response.function_call_arguments.delta` | `delta`, `item_id`, `output_index` — no identity                        | handled, contributes none |
| `response.output_item.added`             | the full item — a function_call's item has **`call_id`** and **`name`** | **no**                    |
| `response.function_call_arguments.done`  | **`arguments`** (complete), **`name`**                                  | **no**                    |
| `response.output_item.done`              | the full item — `call_id`, `name`, `arguments`                          | yes                       |

The adapter reads `fcEvent.call_id` and `fcEvent.name` off the **delta**
event — duck-typed against a type that does not have them. It survives only
because `output_item.done` is handled. A provider that sends
`output_item.added` + `function_call_arguments.done` but omits
`output_item.done` loses **every** tool call the model made.

**Fix:** handle `response.output_item.added` (the earliest and richest
identity source) and `response.function_call_arguments.done` (the
authoritative complete arguments), so identity does not depend on a single
event.

### B3 — malformed tool arguments are swallowed before the app's guard sees them

**PROVEN.** The route has a deliberate guard:

```ts
// src/app/api/chat/route.ts:2367-2388
// If toolArgs is still a string after the parse attempt, the LLM produced
// malformed JSON arguments. Skip this tool call with an error result so the
// model can correct itself, and so the malformed data never reaches the
// approval gates or handleToolCall.
if (typeof toolArgs === 'string') { …skip with an error result… }
```

But the adapter never lets a string reach the route:

```ts
// openaiCompatibleAdapter.ts:548-553 and :672-677
try {
  parsedArgs = JSON.parse(fc.arguments) as Record<string, unknown>;
} catch {
  parsedArgs = {};
}
```

So on the OpenAI-compatible path the guard **never fires**. The tool is
executed with `{}`, and — the guard's own stated purpose — malformed data
_does_ reach the approval gates and `handleToolCall`. A `write_file` with
`{}` is a partial execution.

**Fix:** do not silently substitute `{}`. Either keep the raw string so the
route's guard does its job, or raise here with the same "retry with valid
JSON" message.

### B4 — the authoritative final text and the content-part reasoning form are dropped

**PROVEN.** `ResponseTextDoneEvent` carries the **final** text of a content
part, and `ResponseContentPartAddedEvent.part` may be a `ReasoningText`:

```ts
// responses.d.ts:2010-2021
interface ReasoningText {
  text: string;
  type: 'reasoning_text';
}
```

Both events are unhandled.

**This is the streaming half of a bug already fixed on the other half.**
Commit `cff3523` made the non-streaming path read `reasoningItem.content[]`
as well as `.summary`. The streaming path still understands only
`response.reasoning_text.delta` and `response.reasoning_summary_text.delta`
— not the content-part form. A provider that emits reasoning only as content
parts loses it in streaming mode: _the model reasoned, the tokens were
billed, and the UI shows nothing._ The two paths still disagree about the
same provider's response — the exact class `cff3523` was written to fix, on
the other side of the pair.

### B5 — the non-streaming path overwrites instead of accumulating

**PROVEN.** `toChatApiResponse` assigns per output item:

```ts
case 'message':   { content = extractMessageText(item); break; }     // assignment
case 'reasoning': { thinking = extractReasoningText(item); break; }   // assignment
```

The Responses output array is explicitly multi-item. The SDK marks assistant
messages with a `phase`:

```ts
// responses.d.ts:5040-5044
/**
 * Labels an `assistant` message as intermediate commentary (`commentary`) or
 * the final answer (`final_answer`). For models like `gpt-5.3-codex` and beyond, when
 * sending follow-up requests, preserve and resend phase on all assistant messages
 * — dropping it can degrade performance. Not used for user messages.
 */
phase?: 'commentary' | 'final_answer' | null;
```

**What the user sees:** a commentary message followed by a final answer
leaves only the **last** item in `content` — so if the commentary comes
last, **the final answer is dropped**. The streaming path concatenates
instead, so the two paths disagree about the same response.

`phase` is also never read and never re-sent: `toResponseInputItems` builds
assistant items without it, and `ChatMessage` has no field to carry it — so
the SDK's explicit "preserve and resend phase" instruction is violated in
both directions.

---

## Group C — Budgets, accounting and reasoning continuity

### C1 — reasoning tokens are never read

**PROVEN.** The SDK's usage object carries them:

```ts
// responses.d.ts:5866-5912
export interface ResponseUsage {
  input_tokens: number;
  input_tokens_details: { cached_tokens: number; cache_write_tokens: number };
  output_tokens: number;
  output_tokens_details: { reasoning_tokens: number };
  total_tokens: number;
}
```

The adapter collapses usage to two scalars and discards the rest:

```ts
...(finalResponse?.usage
  ? { prompt_eval_count: finalResponse.usage.input_tokens,
      eval_count: finalResponse.usage.output_tokens }
  : {}),
```

A repo-wide grep for `reasoning_tokens|output_tokens_details|cached_tokens`
finds exactly **one** hit, and it is a _comment_
(`src/tools/impl/contentCompactor.ts:452`). No test anywhere references
`input_tokens`, `output_tokens` or `max_output_tokens` — the usage mapping
is entirely untested.

### C2 — every output cap in the app is reasoning-blind

**PROVEN.** The cap covers both kinds of token:

```ts
// responses.d.ts:7026-7029
/**
 * An upper bound for the number of tokens that can be generated for a response,
 * including visible output tokens and
 * [reasoning tokens](https://platform.openai.com/docs/guides/reasoning).
 */
max_output_tokens?: number | null;
```

Four budgeted call sites set that cap **and** may enable reasoning in the
same request:

| Call site                               | Cap                                   | Reasoning                  |
| --------------------------------------- | ------------------------------------- | -------------------------- |
| `src/services/compact/summarize.ts:118` | `maxOutputTokens: numPredict`         | `reasoningEffort` (`:123`) |
| `src/services/compact/distill.ts:102`   | `maxOutputTokens: options.numPredict` | `reasoningEffort` (`:106`) |
| `src/services/compact/measure.ts:45`    | `maxOutputTokens: 1`                  | `reasoningEffort` (`:49`)  |
| `src/services/titleGeneration.ts`       | **no cap at all**                     | `reasoningEffort` (`:243`) |

A reasoning model with `effort: medium` can spend an entire 4096-token
digest cap on hidden reasoning and return **zero visible digest** — which
`distillOne` records as a _successful empty digest_
(`src/services/compact/distill.ts:164`), silently replacing the tool output
with nothing.

The mitigation already exists — **in one place only**:

```ts
// src/tools/impl/contentCompactor.ts:450-462
// Models like gpt-5-nano otherwise burn the entire maxOutputTokens budget on
// hidden chain-of-thought (reasoning_tokens == maxOutputTokens) and stream zero
// visible content, so compaction fails
```

**Fix:** read `output_tokens_details.reasoning_tokens` (C1) and apply the
existing mitigation on every budgeted path; give the title path a cap.

### C3 — reasoning is not carried across turns

**PROVEN.** The SDK documents the mechanism:

> `reasoning.encrypted_content`: "Includes an encrypted version of reasoning
> tokens in reasoning item outputs. This enables reasoning items to be used in
> multi-turn conversations when using the Responses API statelessly (like when
> the `store` parameter is set to `false`, or when an organization is enrolled
> in the zero data retention program)."

Locopilot does **none** of the three required things: `include` is never set,
`store` is never set, and the reasoning item is never replayed —
`toResponseInputItems` has no `ResponseReasoningItem` branch, and
`ChatMessage` has no slot to hold one.

**What turn 2 actually sends:** instructions + user text + the assistant's
**visible text** + `function_call` items + `function_call_output` items. The
reasoning is read by `extractReasoningText` purely to fill the `thinking`
display string and is then **discarded** — `encrypted_content`, the one
field designed for replay, is never read.

**What the user sees:** on a reasoning model, every turn after the first
starts from scratch — the model re-derives its plan, contradicts its earlier
reasoning, and re-reads files it already read. The "thinking" pane shows
reasoning the model cannot itself see.

**Fix:** request `include: ['reasoning.encrypted_content']`, set
`store: false`, carry the reasoning item on `ChatMessage`, and replay it.

---

## Group D — The request-side contract

### D1 — `store` is never set, so the provider retains the conversation

**PLATFORM.** The SDK documents no default:

```ts
/** Whether to store the generated model response for later retrieval via API. */
store?: boolean | null;
```

The platform default is what applies. From OpenAI's own migration guide:

> "Responses are stored by default." … "To disable storage in either API, set
> `store: false`."

and from their data-controls guide: **"response data will be stored for at
least 30 days"** (a 30-day Application State retention window).

Locopilot sends no `store`, so the provider's default applies — and for
`/v1/responses` that default is `true`. There is no config key, no request
field and no adapter switch for it anywhere in the repo.

**The sharpest contradiction with the project's stated posture.** CLAUDE.md
says _"Local & Private: All inference runs through a local Ollama instance;
no data leaves the machine."_ Sending the transcript to a remote provider
is inherent to using one; **retaining** it there is not. A user pointing
Locopilot at a gateway would reasonably not expect the payloads — system
prompt, user turns, tool outputs, file contents read by `read_file`, command
output from `run_command` — to be kept for later retrieval.

Note the asymmetry that matters for `docs/OPENAI_CHAT_COMPLETIONS_PLAN.md`:
**Chat Completions defaults `store` to `false`.** The chat path would be
more private by default.

**Fix:** send `store: false` by default, with an opt-in config key for users
who want server-side retrieval.

### D2 — `strict: false` opts out of a safety feature the API provides by default

**PROVEN.** The SDK states the default:

```ts
/**
 * Whether to enforce strict parameter validation. If omitted, Responses attempts
 * to use strict validation when the schema is compatible, and falls back to
 * non-strict validation otherwise.
 */
strict?: boolean | null;
```

The adapter hardcodes `strict: false` on every function tool, which opts out
of that. It arrived with the SDK switch (`907da63`) and was never a
deliberate choice — the pre-SDK adapter forwarded `strict` only when the
tool defined it, and Locopilot's `ToolDefinition` never did.

Combined with B3 (no schema validation of the model's arguments), a tool
call whose arguments do not match the schema is executed anyway.

### D3 — `phase` is never carried (see B5)

Adding a `phase` field to `ChatMessage` is the enabling change; the
round-trip is the fix.

---

## Group E — Observability

### E1 — the default-branch gate (see A4)

### E2 — the usage mapping is untested

No test anywhere references `input_tokens`, `output_tokens` or
`max_output_tokens`. The mapping from the API's usage object to
`prompt_eval_count` / `eval_count` — which every authoritative token count
in the app depends on — has no coverage.

---

## Group F — The SDK itself

### F1 — the installed SDK silently drops the final SSE event

**PROVEN, and reproduced.** `openai@6.49.0`'s SSE decoder emits an event only
when it sees a **blank line**:

```js
// node_modules/openai/core/streaming.mjs — class SSEDecoder
decode(line) {
    ...
    if (!line) {                      // ← only a blank line emits the event
        const sse = { event: this.event, data: this.data.join('\n'), raw: this.chunks };
        ...
        return sse;
    }
    this.chunks.push(line);
    ...
}
```

There is **no `flush()`** on `SSEDecoder`. The line decoder IS flushed at EOF
(`_iterSSEMessages`), but that yields the last partial _line_, and
`sseDecoder.decode(<non-empty line>)` only accumulates — it does not emit.

Reproduced against the installed SDK:

```
ends WITH blank line     -> ["response.completed"]
ends WITHOUT blank line  -> []
```

**What the user sees:** when the provider's stream does not end with a
trailing blank line, `response.completed` never arrives. `finalResponse`
stays `null`, so the terminal chunk carries **no usage and no
`done_reason`** — the authoritative token counts degrade to the local
estimate, and the turn reports `doneReason: 'stop'`.

This is openai-node **#2725** (_"emit terminal SSE events missing a trailing
blank line"_), reproduced upstream on 6.40.0 and 7.15.0 and fixed by PR
**#2726**. **`openai` 6.49.0 is the LAST 6.x release**, so the fix exists
only in 7.x.

Two ways out, and they compose:

1. **Upgrade to `openai` 7.** The blocker recorded in `CONFIRMATIONS.md`
   C-036 — _"Node 20 is the gate"_ — **is stale**: the CI workflow now pins
   `node-version: '24'` (commit `abb8668`), which satisfies openai 7's
   `engines.node >= 22`. C-036 should be corrected.
2. **Work around it in the adapter.** The adapter cannot see the dropped
   event, so the workaround is to stop depending on the terminal event:
   treat a stream that ends without `response.completed` as _possibly
   truncated_ rather than _complete_. That is a smaller change than the
   upgrade and it also fixes A1/A2 for the providers that never send a
   terminal event at all (see the provider table below — llama.cpp sends
   none, and hard-codes `"status": "completed"`).

The upgrade also closes a second gap: the research behind this document
found that **openai 6.49.0 lags the current API**. The live OpenAPI spec
(2.3.0) defines `reasoning.context`, `reasoning.mode`, `access_programs`,
`background_options`, `moderation`, `image` and `prompt_cache_options`,
none of which the 6.x SDK types have; and `safety_identifier` is
`maxLength: 64` in the SDK but **128** in the spec.

### F2 — the `create()` union is cast away instead of narrowed

**PROVEN.** The SDK offers three overloads:

```ts
create(body: ResponseCreateParamsNonStreaming, options?): APIPromise<Response>;
create(body: ResponseCreateParamsStreaming,  options?): APIPromise<Stream<ResponseStreamEvent>>;
create(body: ResponseCreateParamsBase,       options?): APIPromise<Stream<ResponseStreamEvent> | Response>;
```

The adapter builds its payload as `ResponseCreateParamsBase` and casts the
result: `as unknown as Promise<Stream<ResponseStreamEvent>>`. The cast hides
the fact that the third overload's return type is a **union** — which is
exactly the mistake a reader would make when the stream branch is taken.

---

## The provider landscape

What the audit found about who actually implements `/v1/responses`, and what
it means for Locopilot's configured providers. The short version: **the
endpoint is much less uniformly implemented than the SDK's types imply.**

| Provider                                   | Serves it?                                                                                            | The part that matters here                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **llama.cpp** (the owner's local provider) | Yes, but it is a **translation layer** — "converting Responses request into Chat Completions request" | The stream is **materially non-conformant**: no `function_call_arguments.done`, no `reasoning_text.done`, no `reasoning_summary_*`, no `failed`/`incomplete`/`error`, and `sequence_number` appears **zero** times. **Truncation is reported as success** — `"status": "completed"` is hard-coded in 7 places and the stop reason is never consulted (llama.cpp#30773, open). Tool `strict` is honoured and **defaults to `true`** there.                                                                                                                              |
| **Ollama** (the owner's default provider)  | Yes, since v0.13.3, well-shaped                                                                       | `store` is hard-coded **false** — no privacy issue there. `include` is parsed and **never consulted**, so `include: ["reasoning.encrypted_content"]` is a **no-op**. `previous_response_id` is parsed and **never read** — a request carrying it returns **HTTP 200 with no prior context**, producing plausible-but-wrong answers. `response.failed` exists; `response.incomplete` and `response.error` do not. A live stream-ordering bug has text and a tool call sharing `output_index = 0`, the message never closed, and `output` reversed (ollama#18798, open). |
| **OpenRouter**                             | Yes, the most faithful gateway                                                                        | **Rejects `store: true` with a 400** ("Requests that set `store: true` or a non-null `previous_response_id` are rejected"). `store` is `const: false` in its spec. So sending `store: false` is not merely more private — it is the only value it accepts. Its SSE uses `data:` lines only, but the SDK yields the parsed JSON, so Locopilot is unaffected.                                                                                                                                                                                                            |
| **vLLM**                                   | Yes, the most spec-faithful of the self-hosted set                                                    | `response.failed` **never** emitted (terminal events are `completed`/`incomplete` only). `store` defaults **off**. Supports `include: ["reasoning.encrypted_content"]`.                                                                                                                                                                                                                                                                                                                                                                                                |
| **NVIDIA NIM**                             | Self-hosted yes; the hosted edge answers it for **~3 of 30 models**                                   | Reasoning is via `--reasoning-parser`, **not** `reasoning_effort`. Statefulness 400s with _"Response store is disabled"_.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **DeepSeek**                               | Yes, but at **`POST /responses`** (not `/v1/responses`)                                               | `reasoning.effort` ∈ `none\|low\|high\|max` (`minimal`→`low`, `medium`/`xhigh`→`high`); `reasoning.summary` "is accepted but no summary is generated"; encrypted reasoning unsupported. Replays a summary-only reasoning item → 400 (the same replay trap, on the Responses path).                                                                                                                                                                                                                                                                                     |
| **Fireworks**                              | Yes                                                                                                   | Documents `response.reasoning_summary_text.*` and **never `response.reasoning_text.delta`** — a client matching on the latter alone sees no reasoning. (Locopilot handles both.)                                                                                                                                                                                                                                                                                                                                                                                       |

Two patterns generalise across everything above:

1. **Statelessness is the norm and it is enforced.** OpenRouter 400s
   `store: true`; Ollama and llama.cpp drop or reject it; NVIDIA NIM 400s
   with _"Response store is disabled"_. Only LiteLLM offers a real store.
2. **`reasoning.encrypted_content` is the single most-dropped field** —
   genuinely supported by OpenRouter and vLLM, and the first casualty
   everywhere else (LiteLLM's bridge keeps 0 of 2 blobs; Ollama parses
   `include` and never consults it). One gateway states why it is
   _structurally_ unsafe across providers: _"only the backend context that
   minted it can decrypt it."_

**What this means for the plan.** C3 (reasoning continuity) is worth doing
for **OpenRouter and vLLM**, and is a **no-op** on Ollama and llama.cpp —
so it must be capability-gated, not unconditional, or it will send fields
those servers ignore. And F1's workaround matters most exactly where the
terminal event is unreliable: llama.cpp (never sends one, and lies about
truncation) and Ollama (no `response.incomplete`).

---

# Phases

Each phase is one commit, ordered so the most severe and most self-contained
land first. Every phase is worth landing even if the chat-completions work
is abandoned.

### Phase A — the turn must not look successful when it was not

| Item | What                                                              |
| ---- | ----------------------------------------------------------------- |
| A1   | Handle `response.failed`, `response.incomplete` and `error`       |
| A2   | Translate the API's `done_reason` into the app's vocabulary       |
| A3   | Surface refusals (streaming and non-streaming)                    |
| A4   | Log every unhandled event type instead of gating on `"reasoning"` |

A2 is the highest-value single change in this document: it restores a
feature that worked before the Responses switch and currently can never fire.

**Needs a decision:** how should `content_filter` map? The app's `DoneReason`
union is `'stop' | 'length' | 'load' | 'unload' | 'unknown'`. A content-filter
stop is neither. Options: add a `'content_filter'` reason; map it to
`'length'` and log; or map it to `'stop'` and log. _Recommendation: add the
reason — it is a distinct outcome the user should be able to see._

**Decision needed:** should a `response.failed` event raise an error (the
turn fails visibly) or complete the turn with the upstream's message as
content? _Recommendation: raise — a provider-side failure is not a
successful empty turn._

Estimated **1 day.**

### Phase B — stop losing data

| Item | What                                                                            |
| ---- | ------------------------------------------------------------------------------- |
| B1   | Send tool-result images as a `function_call_output` item list                   |
| B2   | Handle `response.output_item.added` and `response.function_call_arguments.done` |
| B3   | Stop swallowing malformed tool arguments into `{}`                              |
| B4   | Handle `response.output_text.done` and the content-part reasoning form          |
| B5   | Accumulate output items instead of overwriting; carry `phase`                   |

B1 is the most user-visible: it makes `fetch_image` actually work on this
provider path. B5's `phase` work needs a `ChatMessage` field, which is the
only structural change in this plan.

Estimated **1.5 days.**

### Phase C — budgets and reasoning continuity

| Item | What                                                                                   |
| ---- | -------------------------------------------------------------------------------------- |
| C1   | Read `output_tokens_details.reasoning_tokens` and `input_tokens_details.cached_tokens` |
| C2   | Apply the existing reasoning mitigation on every budgeted path; cap the title path     |
| C3   | Request `include`, set `store: false`, carry and replay the reasoning item             |

C2 is a small change with a large effect: the mitigation is already written
and already proven; it is just applied in one of four places.

C3 is the largest item here — it needs a `ChatMessage` field, a persistence
change (`messages` needs to store the encrypted reasoning), and a projection
change.

Estimated **1.5 days.**

### Phase D — request-side contract

| Item | What                                                 |
| ---- | ---------------------------------------------------- |
| D1   | Send `store: false` by default, with a config opt-in |
| D2   | Omit `strict` so the API attempts strict validation  |

**Decision needed (D1):** the default. `store: false` is the
privacy-consistent choice and matches the chat endpoint's default;
`store: true` matches the Responses endpoint's default and enables
server-side retrieval and `previous_response_id` chaining. _Recommendation:
`false` by default, with a `responsesStore` config key to opt in._

Estimated **0.5 day.**

### Phase E — observability and coverage

| Item | What                                                                             |
| ---- | -------------------------------------------------------------------------------- |
| E1   | Covered by A4                                                                    |
| E2   | Tests for the usage mapping, the event switch, and the `done_reason` translation |

Estimated **0.5 day.**

### Phase F — the SDK and the terminal event

| Item | What                                                                                                                        |
| ---- | --------------------------------------------------------------------------------------------------------------------------- |
| F1a  | Stop depending on the terminal event: a stream that ends without `response.completed` is _possibly truncated_, not complete |
| F1b  | Correct C-036's stale Node gate, and take the `openai` 6 → 7 upgrade when the rest of the majors allow it                   |
| F2   | Narrow the `create()` union with the typed overload instead of casting                                                      |

F1a is the part that matters and it is small: it makes A1 and A2 work for
the providers that never send a terminal event (llama.cpp never does, and
reports truncation as success) as well as for the SDK's own EOF-drop bug.
F1b is a dependency upgrade, not a code change — it is listed here because
it is the other way out of F1, and because C-036's stated blocker is no
longer real.

Estimated **0.5 day** for F1a and F2; the upgrade itself is C-036's
business.

---

## Effort summary

| Phase                                      | Estimate       |
| ------------------------------------------ | -------------- |
| A — failure and truncation must be visible | 1.0 d          |
| B — stop losing data                       | 1.5 d          |
| C — budgets and reasoning continuity       | 1.5 d          |
| D — request-side contract                  | 0.5 d          |
| E — coverage                               | 0.5 d          |
| F — the terminal event and the SDK         | 0.5 d          |
| **Total**                                  | **≈ 5.5 days** |

Phases A, B, D, E and F are independent of the chat-completions work and of
each other.

## CONFIRMATIONS entries to add

Per the repo's discipline, every LIVE claim gets an entry with a recipe:

- **The `store` default on a non-OpenAI provider** — does the Airia /
  OpenRouter / NVIDIA gateway that fronts OpenAI retain the payload when
  `store` is unset? (The OpenAI default is `true`; a gateway's may differ.)
- **Whether any provider accepts `reasoning_effort` together with function
  tools on `/v1/chat/completions`** — already **C-037**; this document does
  not change it.
- **Whether `response.failed` is ever emitted** by the configured providers,
  as opposed to an HTTP error status. If it is never emitted, A1's
  `response.failed` branch is defensive only.
- **Whether a provider that omits `call_id` re-keys it across turns** — the
  provider-side half of B2's identity question.
- **Whether the configured providers emit reasoning as content parts** rather
  than `response.reasoning_text.delta` — the provider-side half of B4.
- **Whether Ollama's `eval_count` includes thinking tokens** — the repo
  assumes neither way, and C1's accounting depends on it.

## Cross-references

- `CONFIRMATIONS.md` **C-007** — reasoning tokens against `max_output_tokens`;
  C2 identifies the concrete code paths.
- `CONFIRMATIONS.md` **C-035** — the id-less tool-call population that B2
  depends on.
- `docs/OPENAI_CHAT_COMPLETIONS_PLAN.md` — the chat endpoint; note that D1
  makes the chat path _more_ private by default, and that the `done_reason`
  translation in A2 is needed on both paths.
- `docs/CHANGELOG.md` — the `openai` 6 → 7 major (C-036) is a separate
  open item and is **not** addressed here.
