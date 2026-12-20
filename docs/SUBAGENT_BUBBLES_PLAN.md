# Plan: structured sub-agent traces ("bubbles inside a sub-agent")

Status (2026-12-14):

- **Phase 0 done.** See its "Outcome" note below and the CHANGELOG entry of the same date.
- **Phase 1 done** (not yet checked in a browser: CONFIRMATIONS C-060). See its "Outcome" note below.
- **Phase 2 done** (not yet checked in a browser, size not measured: C-061). See its "Outcome" note below.
- **Phase 3 done** (not yet checked in a browser: C-062). See its "Outcome" note below.
- **Phase 4 done** (not yet checked in a browser by a person: C-063). See its "Outcome" note below.
- **Phase 5 done** (2026-12-14). See its "Outcome" note below. The browser checks of Phases 1 to 5 are collected in CONFIRMATIONS C-064.
- **D4 decided (2026-12-14): resizable, with a taller default.**
- **D3 decided (2026-12-14): no step cap.** Drawing does not need one (measured, Phase 4), and the owner chose not to cap the size of SAVED traces either. The size cost of a real sweep is still unmeasured (C-061 (2)).
- **D2 decided (2026-12-14): `/dump` prints steps, with tool results in FULL** (not the cards' 2,000-character display limit).
- **D1 decided (2026-12-14): steps only**, no flat `content` saved alongside.
- **D5 decided (2026-12-14): the limits are DISPLAY limits, and the full text is saved in the trace.** A tool card shows the first 2,000 characters of a result, the first 4,000 of its arguments and the last 8,000 of its progress, each with a "Show all (N characters)" control that expands it in place. Nothing is cut when the trace is saved, so the full text is always there to show. The owner chose this over a separate table loaded on click, accepting that a conversation's saved traces (and what the page loads when it opens) grow with everything its sub-agents read. This replaces the preview-only saving in 3.5.

## 1. Goal

Today each sub-agent of a `run_subagents` call is drawn as ONE plain-text log
(`SubagentTraceBubble`, a `<pre>` capped at 300 px). Reasoning, the model's
text, progress lines from nested tools, retry notices and the final report are
all mixed together, so it is hard to see what the agent actually did.

The goal is to draw a sub-agent's activity with the same kinds of blocks as
the main chat:

- a collapsible **reasoning** block per turn;
- the agent's **text** for each turn, rendered as markdown;
- one **tool card** per nested tool call (name, arguments, progress lines,
  and a short preview of the result);
- **notices** (compaction, retries, empty-response retries, errors), styled
  as notices rather than mixed into text;
- the **final report**, clearly marked.

## 2. Where things stand (research findings)

Line numbers are as of commit `3adff5e` (2026-12-14). They will drift; search
for the named symbol if a number no longer matches.

### What the server already knows

While a sub-agent runs, `runSingleAgent` (`src/tools/impl/subAgentTool.ts`)
holds full structure in memory:

- The stream separates reasoning from text (`chunk.message.thinking` vs
  `.content`, around `subAgentTool.ts:1417-1424`). Both go to
  `writeTurnChunk('thinking' | 'content', …)` → `output.writeAgentChunk`.
- The loop keeps `messages: ChatMessage[]` (around `:1140`): assistant
  messages carrying `tool_calls` (id, name, arguments), and tool-result
  messages carrying `tool_call_id` (around `:1737-1744`). This array is local:
  it is dropped when the function returns, and compaction rewrites it.
- `finalContent` (around `:1643-1645`) is the trimmed content of the LAST
  assistant message with non-empty content; it is what goes back to the parent
  via `formatCombinedResults` (`:746-778`).

### What is lost on the way to the page

| Information                                       | Where it is lost                                                                                                                                                                                                                        |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| thinking vs text                                  | The route sends `subagent_chunk { type: 'thinking' \| 'content' }` (`route.ts:~2642-2653`), but `SubagentTraceBook.appendChunk` (`src/services/subagentTraces.ts:38`) stores it untyped, and `sseRouting.ts:260-279` drops `data.type`. |
| nested tool call start (name + arguments)         | Only passed to `onProgress?.(…)` (around `subAgentTool.ts:1704`), and the route passes `onProgress = undefined` for `run_subagents` (`route.ts:~2736`). Never reaches the trace.                                                        |
| nested tool results                               | Pushed into the agent's `messages` only. Never reaches the trace.                                                                                                                                                                       |
| which nested call a progress line belongs to      | The sink built by `makeAgentSink(output, agent.id)` (`subAgentTool.ts:372-393`) carries the agent id only. The nested `toolCall.id` is in scope in `executeNestedToolCall` (`~:843`) but used only for diagnostics.                     |
| `run_command` live progress ("receiving stdout…") | `nestedProgress` wraps an undefined `onProgress`, so those lines are dropped (`runCommandTool.ts:~507-663`). Its header and exit lines DO arrive via `writeLine`.                                                                       |
| which text is the final report                    | Not marked anywhere in the trace.                                                                                                                                                                                                       |
| the budget note                                   | Attached to messages only (`~:1775`). Correct: it is model-facing, not user-facing. Keep it that way.                                                                                                                                   |

### What is written to the trace today (all through the sink)

| Kind                                                            | Source (approximate lines in `subAgentTool.ts`)                                                             |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| reasoning delta                                                 | `writeTurnChunk('thinking')` ~1418                                                                          |
| text delta (including the final answer)                         | `writeTurnChunk('content')` ~1422; `'\n'` separator after each turn ~1639                                   |
| retry notices `↻ …`                                             | ~1523, ~1569-1572                                                                                           |
| compaction notices / failures                                   | ~542-546, ~620-623, ~657 (`autoCompactSubAgentIfNeeded`)                                                    |
| `⚠` compaction-cannot-retry / retry cancelled                   | ~1530-1534, ~1603                                                                                           |
| `[empty response #n/m]`                                         | ~1671-1673                                                                                                  |
| `Sub-agent tool error: …`                                       | ~1734                                                                                                       |
| `⚠ Sub-agent stopped: …`                                        | ~1104 (called from ~1454, ~1610, ~1803)                                                                     |
| approval prompt / decision, `Requesting a command:`             | ~924-1014 (`executeNestedToolCall`)                                                                         |
| nested tool progress (`web_search`, `fetch_url`, `fetch_image`) | registry wrappers route `onProgress` to `output.writeLine` (`toolRegistry.ts:~426-428, ~450-452, ~505-507`) |
| `clearAgentContent(id, chars)`                                  | ~1351 (from ~1522, ~1568): drops the end of the text before a re-issued turn                                |
| `reportTps`, `reportAgentContext`                               | not trace text                                                                                              |

### Server → page transport today

- Sink: `subagentOutputSink` in `src/app/api/chat/route.ts` (~2611-2708).
- Events (`src/types/sse.ts:83-112`, names in `src/services/sseNames.ts`):
  - `subagent_output { toolCallId, agentId, message }`: one line, sanitised, blank lines skipped;
  - `subagent_chunk { toolCallId, agentId, type, text }`;
  - `clear_subagent { toolCallId, agentId, content }`: the remaining text after a drop;
  - `subagent_context { … }`: live; the last reading is also saved on the trace (2026-12-20).
- Server copy: `SubagentTraceBook` keyed by (tool call id, agent id) → one string.
  - `appendLine` adds a newline;
  - `appendChunk` is raw;
  - `dropTail` is character-based (`subagentTraces.ts:54-68`);
  - `take(callId)` returns `{ agentId, content }[]`.
- Saved on the tool message as `subagentTraces` (`route.ts:~2797-2799`), in the
  `messages.subagent_traces` JSON column (on `messages` AND `messages_staging`,
  `history.ts:~271-274`).
  - Written for `tool` rows only (`~700-703`).
  - Read back by `parseSubagentTraces` (`~787-802`, keeps only `agentId` and `content`).
- Validated by `chatMessageGuard.ts:~27-28` and sanitised by `textUtils.ts:~83-88`.
  Both assume `content: string`.
- Kept out of model requests by `toWireMessages` (`wireMessages.ts:~21`, `UI_ONLY_FIELDS`).
- **No size cap anywhere** (trace book, route, history, guard, sanitiser, UI).

### Page side today

- `chatStore.ts`:
  - `SUBAGENT_CHUNK` appends raw text (`~1341-1351`);
  - `CLEAR_SUBAGENT_CONTENT` replaces it (`~1352-1370`);
  - `SUBAGENT_OUTPUT` appends a line (`~1371-1379`);
  - `SUBAGENT_CONTEXT` sets `contextUsage`.
  - All of them go through `withSubagentTrace` / `replaceSubagentTrace` (`~783-844`),
    which copy only the one card and its traces array (the memo rule).
- Chunks are coalesced per (session, call, agent) in `useChatStream.ts:~360-376`
  with a 50 ms timer that is **reset on every chunk** (a debounce, so a
  continuous stream may only flush when it pauses — unconfirmed, see Phase 0).
- `SubagentTraceBubble.tsx`:
  - collapsible, expanded by default;
  - auto-scrolls its `<pre>` to the bottom on every content change;
  - header `🤖 agentId` plus the context label.
  - SCSS: `max-height: 300px`, `overflow-y: auto`, `max-width: 90%`.
- The main chat's bubbles are pure functions of a `ChatMessage` (no chat
  context reads; only user bubbles take delete callbacks). Reasoning is
  drawn INLINE in `ChatMessageBubble.tsx` (~104-127, toggle at :107-110,
  collapsed by default, opened while there is thinking but no content yet).
- `ToolMessageBubble` renders `{message.content}` as plain text, not markdown.
- No list virtualisation anywhere; `MarkdownMessage` re-processes its frozen
  part whenever `source` changes.
- Rules pinned by `tests/message-memo.test.mjs`:
  - no `useChat(` / `useContext(` under `ChatMessageBubble/` or `MarkdownMessage/`;
  - `ChatMessageBubble` exported through `memo`;
  - no inline arrow/object/array props on `<ChatMessageBubble>` in `MessagesArea`;
  - delete props on user bubbles only.

### Tests that pin the current shape (will need updating)

- `tests/subagent-traces.test.mjs`: trace book; "lines are separated by one newline…; chunks are raw" (~116); dropTail (~125-158); wire projection; sanitising; save/load; compaction.
- `tests/subagent-traces-route.test.mjs`: events carry call id + agent id; trace saved as `{agentId, content}`; save order; never sent to the provider.
- `tests/subagent-output.test.mjs`: per-line attribution, no prefixes.
- `tests/subagent-log-migration.test.mjs` + `src/services/subagentLogMigration.ts`: legacy `subagent_log` rows → `{agentId, content}`.
- `tests/subagent-transient-retry.test.mjs`: `clear_subagent` / dropTail, and the context reports.
- Sub-agent cases in `tests/chat-store.test.mjs`, `tests/sse-routing.test.mjs`, `tests/message-memo.test.mjs`.

### Not yet determined

1. Whether steering messages applied to a sub-agent (`route.ts:~1063+`) appear in the trace.
2. Whether a nested tool-call id can equal one of the parent's. Ids come from the provider. Assume it CAN; design so it does not matter.
3. How `MarkdownMessage`'s `extractFrozenBlocks` cost scales with text size.
4. Whether the 50 ms chunk coalescer really starves a continuous stream.

## 3. Target design

### 3.1 Data model: a typed, append-only list of steps

Extend `SubagentTrace` (`src/services/adapters/llmAdapter.ts`) with:

```ts
export type SubagentStep =
  | { kind: 'thinking'; turn: number; text: string }
  | { kind: 'text'; turn: number; text: string }
  | { kind: 'notice'; turn: number; text: string; tone: 'info' | 'warning' | 'error' }
  | {
      kind: 'tool';
      turn: number;
      callId: string; // the NESTED tool call id (scoped to this agent)
      name: string;
      arguments: string; // JSON text, as the model sent it (capped)
      progress: string; // progress lines, newline-joined
      result?: {
        preview: string; // first N characters of the result
        totalChars: number; // so the UI can say "showing 2,000 of 48,113"
        isError: boolean;
      };
    };

export interface SubagentTrace {
  agentId: string;
  content: string; // legacy flat text — see 3.4
  steps?: SubagentStep[]; // new; absent on legacy rows
  finalTurn?: number; // the turn whose text is the final report
  contextUsage?: SubagentContextUsage; // last reading saved (2026-12-20)
}
```

Why this shape:

- **A discriminated union** (`kind`) means the compiler checks that every
  kind is handled by the guard, the sanitiser, the reducer and the renderer
  (an exhaustive `switch` with a `never` default).
- **`turn` on every step**: the loop already knows its turn number. It gives
  three things for free:
  - grouping in the UI (one section per turn);
  - "drop the re-issued turn" becomes "remove steps with `turn === n`"
    instead of cutting characters off a string;
  - the final report is identified by `finalTurn`, not by guessing.
- **Progress and result live inside the tool step**, so progress lines can
  never be attributed to the wrong tool, and the card is self-contained.
- **Append-only**: an update either pushes a new step or replaces the LAST
  step (a text delta) or one tool step (progress/result). Earlier steps keep
  their object identity, so `React.memo` on a step component skips them.

### 3.2 Transport: owned events, never the main chat's events

Do NOT reuse `thinking` / `chunk` / `tool_call` / `tool_result` /
`tool_progress`: their payloads carry no owner, so the reducer would write
sub-agent text into the main assistant bubble.

Proposed events (all carry `toolCallId` = the parent `run_subagents` call and
`agentId`; added to `SseEventPayloadMap` AND `SSE_EVENT_NAMES` together):

| Event                         | Payload (besides `toolCallId`, `agentId`)             | Reducer effect                                                                            |
| ----------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `subagent_chunk` (existing)   | `type: 'thinking' \| 'content'`, `text`, **+ `turn`** | append to the last step if same kind and turn, else push a new `thinking`/`text` step     |
| `subagent_output` (existing)  | `message`, **+ `turn`, `tone?`, `nestedCallId?`**     | with `nestedCallId`: append to that tool step's `progress`; without: push a `notice` step |
| `subagent_tool_call` (new)    | `turn`, `nestedCallId`, `name`, `arguments`           | push a `tool` step                                                                        |
| `subagent_tool_result` (new)  | `nestedCallId`, `preview`, `totalChars`, `isError`    | set `result` on that tool step                                                            |
| `clear_subagent` (existing)   | **+ `dropTurn`** (keep `content` for the legacy path) | remove steps with `turn === dropTurn`                                                     |
| `subagent_final` (new)        | `turn`                                                | set `finalTurn`                                                                           |
| `subagent_context` (existing) | unchanged                                             | unchanged                                                                                 |

Rules:

- **Lookup by nested call id is always scoped** to (parent call id, agent id),
  never global, so a nested id that repeats a parent id cannot collide.
  Never route sub-agent events through `findCallCardIndex`.
- `sseRouting.routeSseEvent` stays a pure function. Malformed fields degrade
  to safe defaults, as `nonNegative` does for `subagent_context`.
- Background sessions: the new actions go through `dispatchOwned` like every
  other per-session frame. No new path around the update batcher.

### 3.3 Server: `SubagentTraceBook` builds steps

- `SubagentTraceBook` becomes the single place that turns sink calls into steps.
  It mirrors the reducer's rules exactly, so the saved trace equals the live one.
  Share ONE pure step-applying module between server and client, e.g.
  `src/services/subagentSteps.ts` with no imports beyond types:
  `applySubagentStepEvent(steps, event) → steps`. Both
  `SubagentTraceBook` and the chatStore reducer call it. That is the main
  guard against drift, and it is trivially unit-testable.
- `ToolOutputSink` gains optional, typed methods (called with `?.`, like
  `reportAgentContext`):
  - `startAgentTool?(agentId, turn, nestedCallId, name, args)`;
  - `finishAgentTool?(agentId, nestedCallId, result)`;
  - `markAgentFinal?(agentId, turn)`.
    Optional methods keep every other sink (main loop, tests, CLI) working
    unchanged: the open/closed principle and interface segregation.
- `makeAgentSink(output, agentId)` gets an optional `nestedCallId`, so a
  nested tool's `writeLine` progress is attributed to its own card.
  `executeNestedToolCall` builds that per-call sink. It already has
  `toolCall.id` in scope.
- `writeTurnChunk` and `writeLine` pass the current turn number.
- Notice tone is chosen at the call site (`⚠` → `warning`,
  `Sub-agent stopped` / tool error → `error`, else `info`), not parsed from text.
- The sub-agent chunk path should clean text the same way the main path does
  (`sanitizeAssistantTextFragment`), which it currently does not (Phase 0).

### 3.4 Persistence and old conversations

- Save `steps` and `finalTurn` inside the existing `subagent_traces` JSON
  column. **No schema change.**
- **Old rows** have `content` only. The reader (`parseSubagentTraces`) keeps
  them as they are, and the renderer draws a trace with no `steps` exactly as
  today (plain text). No migration of existing rows is needed, and none
  should be attempted: the flat text cannot be split reliably.
- **Decision needed (D1):** keep writing `content` alongside `steps`?
  - **(a)** Keep it: older open tabs and `/dump` keep working, at the cost of
    roughly doubling trace size.
  - **(b)** Derive it on read with a single `flattenSteps(steps)` helper.
    This keeps storage small and is the recommended option.
- Guard (`chatMessageGuard.ts`) and sanitiser (`textUtils.ts`) learn the union.
  Unknown `kind` → drop that step (do not reject the whole message), so a
  future kind does not break an older server reading a newer row.
- `toWireMessages` already drops `subagentTraces` as a whole. Verify the new
  fields cannot leak (a test, not a code change).
- `/dump`: decide whether it prints steps or the flattened text (D2).

### 3.5 Size limits (new; there are none today)

Proposed constants in `src/constants.ts`. The values are **proposals** to be
confirmed, not measured:

| Constant                             | Proposed       | Why                                                                                                                                  |
| ------------------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `SUBAGENT_TOOL_RESULT_PREVIEW_CHARS` | 2,000          | Results can be whole web pages or build logs. Save a preview plus `totalChars`, never the full result.                               |
| `SUBAGENT_TOOL_ARGS_MAX_CHARS`       | 4,000          | Arguments can embed file contents (e.g. a write).                                                                                    |
| `SUBAGENT_TOOL_PROGRESS_MAX_CHARS`   | 8,000 per tool | Long-running commands print a lot. Keep the tail and say so.                                                                         |
| `SUBAGENT_TRACE_MAX_STEPS`           | to decide (D3) | A runaway agent could produce thousands of steps. Over the cap, keep the first and last N and insert one notice: "N steps not kept". |

Every cut must SAY it was cut (same principle as `search_files`: no silent limits).

**Superseded for the three tool limits by D5 (2026-12-14):** they limit what a card SHOWS until "Show all" is clicked, not what is saved. `SUBAGENT_TRACE_MAX_STEPS` (D3) is still open.

### 3.6 Rendering

- **Extract shared pieces** from `ChatMessageBubble.tsx` instead of nesting the
  whole bubble (nesting creates a circular import
  `ChatMessageBubble → ToolMessageBubble → ChatMessageBubble`, and drags in
  delete/approval props a sub-agent does not have):
  - `ReasoningBlock` (`{ text, streaming }`): the current inline toggle.
    Collapsed by default, opened while streaming with no text yet. The main
    bubble then uses it too, so there is ONE copy.
  - `ToolCallCard` (`{ name, arguments, progress, result }`): new, used by
    sub-agent tool steps. Possibly later by the main chat (out of scope here).
  - Text steps reuse `MarkdownMessage` (already dynamic, `ssr: false`) inside
    `MarkdownErrorBoundary`, as the assistant bubble does.
- `SubagentTraceBubble` becomes:
  - header (unchanged: id + context usage);
  - when `steps` exists, a `SubagentStepList`;
  - otherwise the existing `<pre>` (legacy).
- `SubagentStepView = memo(...)`, keyed by step index. This is safe because
  steps are only appended or removed from the END (a dropped turn is always
  the last turn).
- **Grouping by turn**: finished turns collapse to one summary line, e.g.
  "Turn 3 · reasoning · 2 tool calls (web_search, fetch_url)", and only the
  current turn and the final report are expanded. This is the main defence
  against slow rendering, because there is no virtualisation.
- **Final report**: rendered last, highlighted, always expanded, with a
  copy button (`CopyMarkdownButton`).
- **Notices**: one-line, muted (`info`), amber (`warning`, `--color-warning`)
  or red (`error`).
- **Auto-scroll**: stick to the bottom only while the user is already at
  the bottom. Today it always jumps, which fights a user scrolling back.
- CSS: `content-visibility: auto` on collapsed turns is a cheap win. The
  300 px `max-height` probably needs to grow or become resizable (D4).
- All of it stays under `ChatMessageBubble/`, so: no `useChat`/`useContext`
  there (memo test), and no inline object/array props passed down from
  `MessagesArea`.

### 3.7 Principles to hold throughout

- **Separation of concerns.** The step logic is pure (`subagentSteps.ts`).
  The sink only emits. The reducer and the trace book only apply. Components
  only draw.
- **Single source of truth.** One step-applying function used by the server
  and the client. One `flattenSteps`. One `ReasoningBlock`.
- **UI-only stays UI-only.** Steps never reach a model (`toWireMessages`), are
  never summarised by compaction, and are never counted by the tokenizer.
- **Memo rule.** Replace only the changed card → trace → step. Never
  `.map(s => ({ ...s }))`.
- **Backwards compatible reads, forward-tolerant parsing.** Old rows render
  as before. Unknown step kinds are skipped, not fatal.
- **No silent limits.** Every cap is a named constant, and every cut is
  visible to the user.
- **Privacy.** Tool arguments and results can contain personal or customer
  data (this is a lending organisation). Previews are saved locally in
  SQLite exactly as the full trace text is today. Do not add any new place
  where they leave the machine, and keep them out of diagnostics logs.
- **Phase by phase.** Every phase ships on its own, with tests, a CHANGELOG
  entry, a `CLAUDE.md` update for any changed convention, and `CONFIRMATIONS.md`
  entries for anything not verified (e.g. browser checks, Node 24 suites).

## 4. Phases

Each phase is independently shippable and leaves the app working.

### Phase 0: groundwork and small existing fixes

Small, low-risk, and makes the later phases cleaner.

1. **Extract `ReasoningBlock`** from `ChatMessageBubble.tsx` (~104-127) into
   `src/components/ChatMessageBubble/ReasoningBlock/` (tsx + scss). The main
   bubble uses it, with no visual change.
2. **Sanitise sub-agent chunks** like main chunks: apply
   `sanitizeAssistantTextFragment` in the route's sub-agent chunk path
   (~2642-2654). Check that the trace book and the event get the same
   cleaned text.
3. **Check the chunk coalescer** (`useChatStream.ts:~360-376`): confirm
   whether resetting the 50 ms timer on every chunk starves a continuous
   stream. If it does, change it to a fixed window (flush at most every
   50 ms from the first queued chunk), like `updateBatcher`.
4. Resolve open question 1 (steering messages in the trace) by reading
   `route.ts:~1063+`.

- Tests:
  - message-memo still passes;
  - a unit test for the coalescer's flush timing (fake clock, `tests/helpers/fakeClock.mjs`);
  - route test: a chunk carrying a special token is cleaned in both the event and the saved trace.
- Docs: CHANGELOG entry; `CLAUDE.md` if the coalescer rule is documented.

**Outcome (2026-12-14):**

1. **Done.** `ReasoningBlock` is controlled (`text`, `open`, `onToggle`) and memoised. The assistant bubble keeps the open state, because its "..." placeholder also toggles it. A sub-agent turn will need a small wrapper that holds its own open state.
2. **Done, with one deviation from the plan.**
   - The cleaning is in `writeTurnChunk` (`subAgentTool.ts`), NOT in the route. `turnChunkChars` must equal what the sink appended, and cleaning in the route would have broken the re-issue clear.
   - It does NOT use the old per-chunk `sanitizeAssistantTextFragment`, which turned out to drop ordinary words (C-059B, confirmed on a local model). That rule is now removed from both loops; a chunk only has special tokens stripped, per the "Strip Special Model Tokens" setting.
3. **Confirmed and fixed.**
   - The timer was a debounce. It is now a fixed window, in `src/app/lib/subagentTextBuffer.ts` (fake-clock tests in `tests/subagent-text-buffer.test.mjs`).
   - Also found and fixed: a sub-agent LINE could overtake text streamed before it. Lines were dispatched at once while text waited in the buffer; a line now flushes its agent's text first.
4. **Answered: steers are NOT in the trace.** `applySteerToSubAgent` pushes the steer into the agent's in-memory history only. The page shows it as a user bubble in the MAIN transcript, and it appears not to be saved (C-059 finding A). Phase 2 should add a `notice`-style step, e.g. `↪ steer: …`, to the agent's trace, saved with it, and stop echoing it into the main transcript.

### Phase 1: the step model, plus reasoning vs text (live and saved)

Delivers the first visible win: reasoning collapses separately from text,
and the turns are visible.

1. Add `SubagentStep` (only the kinds `thinking` and `text` are produced yet,
   but define the full union now) and `steps?`, `finalTurn?` on
   `SubagentTrace`; re-export from `src/services/llm.ts`.
2. Create `src/services/subagentSteps.ts`:
   - `applySubagentStepEvent`;
   - `flattenSteps`;
   - `dropTurn`;
   - the caps from 3.5 (as constants in `src/constants.ts`).
     It must be pure and import types only, so it can run in the browser.
3. Server:
   - `runSingleAgent` keeps a `turn` counter and passes it to
     `writeTurnChunk` → `writeAgentChunk(agentId, type, text, turn)`
     (an extra optional parameter on the sink method);
   - the route adds `turn` to `subagent_chunk`;
   - `SubagentTraceBook.appendChunk` applies the step event;
   - `take()` returns `steps` (and `content` per D1).
4. Re-issued turns: `clearAgentContent` gains the turn being dropped; the
   book removes that turn's steps, and `clear_subagent` carries `dropTurn`.
   Keep the char-based path for the legacy `content`.
5. Client:
   - `sseRouting` keeps `type` and `turn`;
   - `SUBAGENT_CHUNK` / `CLEAR_SUBAGENT_CONTENT` apply via `applySubagentStepEvent`
     inside `withSubagentTrace` (replacing only the last step).
   - The coalescer must coalesce per (call, agent, type, turn), not just
     (call, agent), or a thinking delta and a text delta merge.
6. Persistence:
   - guard (`chatMessageGuard.ts`) and sanitiser (`textUtils.ts`) accept and
     clean `steps`;
   - `parseSubagentTraces` keeps `steps` / `finalTurn`, skipping unknown kinds.
7. Rendering: `SubagentStepList` draws turns:
   - `ReasoningBlock` for thinking;
   - `MarkdownMessage` for text.
     Lines (`subagent_output`) are still drawn in-line as plain notices for now,
     so nothing is lost before Phase 2.
8. Legacy traces with no `steps`: unchanged `<pre>`.

- Tests:
  - new `tests/subagent-steps.test.mjs`, covering the pure module:
    - append and merge rules;
    - a kind change starts a new step;
    - a turn change starts a new step;
    - `dropTurn`;
    - `flattenSteps`;
    - unknown kinds skipped;
  - updates to `subagent-traces`, `subagent-traces-route` (saved shape),
    `chat-store` (including the leave-and-come-back replay with steps),
    `sse-routing`, `message-memo` (an earlier step keeps its identity after a
    delta), and `subagent-transient-retry` (a re-issued turn removes exactly
    that turn's steps).
- Verification: browser check of a live batch and of a reloaded conversation;
  record in `CONFIRMATIONS.md` if not done.

**Outcome (2026-12-14):**

1. **Done as planned, with these deviations:**
   - **Lines became `notice` steps now, not in Phase 2.** With steps only (D1), a line had nowhere else to be saved. Consecutive lines of one turn are ONE notice (joined by newlines), so a command's output is not one step per line. Every notice is `info` for now; choosing the tone at the call site is still Phase 2.
   - **A turn number per model CALL, a retried one included** (not per successful turn). The drop then names the failed attempt exactly, and a replayed clear cannot reach the re-issue. Headings number turns by position, so a retry shows as its own turn holding the "↻ Provider error" notice.
   - **A dropped turn keeps its notices** (the plan said "remove steps with `turn === dropTurn`"). The old character-based drop only counted streamed text, and the retry notice explains the drop.
   - **The turn reaches every write through one wrapper,** `withAgentTurn` (`subAgentTool.ts`), instead of an extra parameter at each call site. Tools' progress lines get it for free.
   - **`clear_subagent` carries `dropTurn` only.** The remaining text it used to carry no longer exists.
   - **The coalescer flushes on a change of kind or turn** rather than keying by them: two entries per agent would leave their order to the timers.
   - **The trailing newline after each sub-agent turn is gone.** It only separated turns in the flat text.
2. **Not done, on purpose:**
   - the caps of 3.5 (tool caps are Phase 2; the step cap is D3);
   - `flattenSteps` (nothing needs it yet: `/dump` does not print traces, D2).
3. **Found and fixed on the way:** a store update that changed nothing still copied the message (a redraw for nothing). `replaceSubagentTrace` now returns no change.

### Phase 2: tool cards and notices

1. Sink methods `startAgentTool?` / `finishAgentTool?`; called from
   `executeNestedToolCall` (start before execution, finish with the
   capped preview after).
2. A per-nested-call sink (`makeAgentSink(output, agentId, nestedCallId)`) so
   `web_search` / `fetch_url` / `fetch_image` progress lands on its card.
3. Give `run_command` inside a sub-agent a real `onProgress`, so its live
   lines are no longer dropped (decide whether to show all of them or only
   the tail, per the progress cap).
4. New events `subagent_tool_call` / `subagent_tool_result`; `subagent_output`
   gains `nestedCallId?`, `tone?` and `turn`. Add to `SseEventPayloadMap`,
   `SSE_EVENT_NAMES`, `sseRouting`, reducer actions, `TURN` replay in
   `chat-store.test.mjs`.
5. Notice tone set at each `writeLine` call site listed in section 2 (retry,
   compaction, empty response, tool error, stopped, approval).
6. Approval prompts for nested `run_command`: they currently appear as lines.
   Attach them to the tool card (still informational; the real approval
   modal is unchanged).
7. Rendering: `ToolCallCard`:
   - name;
   - arguments (pretty JSON, collapsible, capped);
   - progress (monospace, tail);
   - result preview with "showing X of Y characters" and an error style.

- Tests:
  - scoped lookup: a nested call id equal to the parent's id does not touch
    the parent card;
  - progress is attributed to the right card when two tools of the same
    name run in one turn;
  - caps say they cut;
  - route test: events in order, saved trace equals the live trace.

**Outcome (2026-12-14):**

1. **Done, with these deviations:**
   - **The full text is saved (D5)**, so the tool step's result is `{ text, isError, images? }`, not a preview plus a count; the limits of 3.5 are display limits with "Show all".
   - **The card's key is `<turn>.<index>`, made by the loop**, not the provider's call id (Ollama may send none, and ids repeat across turns). Lookup is the LATEST card with that key, scoped to the call and agent as planned.
   - **Start and finish are in the loop, not in `executeNestedToolCall`,** so one place covers every path (a refused repeat, a throw, the early returns), and every card is finished.
   - **`isError` comes from a new optional `ToolCallResult.isError`,** set at the sites that know (an unknown tool, unreadable arguments, a rejection, a throw, a refused repeat), never parsed from text.
   - **`run_command` progress:** the tool sends a status phrase per piece of output, not the output (which is in the result). The card shows each phrase once: a line that repeats the card's last line is skipped by the shared rule.
   - **No separate tone parser:** `makeAgentSink` gained `notice(text, tone)`, and the warning and error lines call it.
   - **The "Sub-agent tool error: …" line is gone**: the error is the card's result, in red.
   - **Chat requests no longer send traces back** (owner's decision, after D5's cost was spelled out): the route keeps its saved copies, so posting them only made each request carry every tool output. `/compact` still sends them.
2. **Not done, on purpose:** `subagent_final` / `finalTurn` (Phase 3); `/dump` (D2); a step cap (D3); showing a steer in the agent's trace (Phase 0 finding A): it also needs the main transcript's steer echo changed, which touches the steer hold-until-ack rule.
3. **Test added for drift:** the route test rebuilds the trace from the live events with the shared rule and checks it equals the saved trace, tool cards included.

### Phase 3: the final report

1. At the end of `runSingleAgent`, determine which turn produced
   `finalContent` (track it where `finalContent` is chosen, ~1643-1645, which
   also covers the "last turn empty, earlier text used" edge case) and call
   `markAgentFinal?(agentId, turn)` → `subagent_final`.
2. Rendering:
   - the final turn's text is drawn as a highlighted "Final report" block,
     expanded, with a copy button;
   - earlier turns collapse to their summary lines once the final report exists.
3. An agent that stopped with an error has no `finalTurn`. Show the `error`
   notice prominently instead.

- Tests:
  - normal completion;
  - the empty-last-turn edge case;
  - an interrupted batch (traces kept, no final);
  - a failed agent.

**Outcome (2026-12-14):**

1. **Done, with these deviations:**
   - **The sink method is `markAgentFinal`**, called once at the end of `runSingleAgent` and only for an agent that finished with text; the book's `markFinal` refuses an agent with no trace, so the event is sent only when the mark was recorded.
   - **Every turn folds, the report's turn included**: the report's TEXT is pulled out and drawn last; the rest of that turn (its reasoning, tool cards, notices) stays behind its fold. The plan said "earlier turns"; a later empty turn (the empty-last-turn case) folds too.
   - **A failed agent is drawn unfolded** rather than with a separate prominent error block: its "Sub-agent stopped" line is already a red notice (Phase 2 tones) and stays in view because nothing folds.
   - **The summary line** is `summariseTurn` (`src/app/lib/subagentTurnSummary.ts`): reasoning, text, tool calls with their names and failures, and notices by tone.
2. **Not done, on purpose:** stick-to-bottom scrolling, a taller box (D4) and measuring a large trace (Phase 4); `/dump` (D2).

### Phase 4: rendering performance and polish

1. Turn grouping with collapsed summaries (if not already done in Phases 1–3);
   `content-visibility: auto` on collapsed turns.
2. Stick-to-bottom auto-scroll only when already at the bottom.
3. Resizable or taller trace box (D4).
4. Measure: a trace with ~500 steps in a dev build. Check main-thread time
   per chunk with the trace open and collapsed (compare with the
   measurement method used for the background batcher in `CLAUDE.md`).
   Record the numbers in the CHANGELOG.
5. `SUBAGENT_TRACE_MAX_STEPS` enforcement (D3) if measurement shows it is needed.

**Outcome (2026-12-14):**

1. **`content-visibility` was tried and REMOVED.** The scroll checks below caught it: a turn the browser has not drawn yet has a placeholder height, so after the box scrolls to its end the turns now in view grow to their real size, the box is no longer at its end, and following stops; the jump to the report's start was off for the same reason. Its only gain was the first draw of a long UNFOLDED trace (a running agent, or one with no report), about 3× faster, while each update got slightly slower. Folding (Phase 3) already keeps a finished trace cheap, so it was not worth working around.
2. **Stick-to-bottom.** The box follows new output while it is at its end (within 24 px). Only the USER stops it: a scroll that moved the view up within a second of their own input (a wheel, a touch, a key, a press on the scroll bar; `nextFollowing`, `src/app/lib/subagentTraceBox.ts`). The page moves the view by itself too (the content can shrink for a moment while the markdown component loads, and the event of our own scroll can arrive after more content was drawn), and that must not stop it. Reaching the end again resumes following. A `ResizeObserver` keeps the end in view when the content grows AFTER an update was drawn (the markdown is drawn a moment later), deciding first whether the user has just scrolled up. Scroll anchoring is off for the box (`overflow-anchor: none`): it moved the view when text above it changed height, which read as the user scrolling up. When the agent gets its final report, the box scrolls ONCE to the report's start and stops following; a saved trace with a report opens there, one without opens at its end. This settles the scroll concern in C-062.
3. **D4:** the default maximum height is `min(60vh, 600px)` (was 300 px). A bar under the box changes it: drag, or focus it and press the up and down arrows (40 px a press); a double-click goes back to the default. The bar sets the MAXIMUM height, so a short trace gains no empty space. The height is saved in the browser (`localStorage`, `locopilot.subagentTraceHeight`) and applies to every trace, in every conversation and tab; it is kept between 120 px and 90% of the window.
4. **Measured** with `scripts/measure-subagent-trace.mjs`: the real `SubagentTraceBubble` in headless Chromium with the app's compiled styles; the time is the React render plus the layout the scroll code reads, paint not included. This is not the dev-server method used for the background batcher: it isolates the trace, so it says nothing about the rest of the page. Five steps a turn (reasoning, reply, a tool card with a 4,000-character result, a progress line, a notice). One run each, on this machine, final code; first-draw times vary by up to about 2× between runs.

   | Case                              | Dev build: update median / p95 | Prod build: update median / p95 | First draw (dev / prod) |
   | --------------------------------- | ------------------------------ | ------------------------------- | ----------------------- |
   | 500 steps, open, live             | 3.6 ms / 12.3 ms               | 1.5 ms / 2.6 ms                 | 51 ms / 69 ms           |
   | 500 steps, collapsed, live        | 0.6 ms / 0.8 ms                | 0.2 ms / 0.3 ms                 | —                       |
   | 500 steps, saved, folded (report) | —                              | —                               | 17 ms / 5 ms            |
   | 500 steps, saved, unfolded        | —                              | —                               | 113 ms / 42 ms          |
   | 2,000 steps, open, live           | 11.2 ms / 45.8 ms              | 2.6 ms / 4.4 ms                 | 187 ms / 169 ms         |
   | 2,000 steps, collapsed, live      | 0.6 ms / 0.8 ms                | 0.2 ms / 0.2 ms                 | —                       |
   | 2,000 steps, saved, folded        | —                              | —                               | 42 ms / 13 ms           |
   | 2,000 steps, saved, unfolded      | —                              | —                               | 295 ms / 134 ms         |

   What it shows: an update costs a few milliseconds even at 2,000 steps in a production build, because only the changed step is drawn again (the steps are memoised); a collapsed trace costs almost nothing. The cost that grows with the trace is the FIRST draw of an unfolded one (134 ms in production at 2,000 steps), paid once when it is opened or the page reloads. Folding is the biggest saving for a finished agent.

   The same script CHECKS the scrolling, in both builds: at the end after the first draw and after 40 updates; unmoved while the user reads higher up; following again after returning; a long report's start at the top of the box. All passed, at 500 and at 2,000 steps, and in 12 repeated runs (they failed in about half the runs before the fixes in item 2).

5. **D3 not enforced:** drawing does not need a step cap. A cap would still limit the size of SAVED traces (Risks, below); that is a separate decision for the owner.

### Phase 5: clean-up and documentation

1. Decide whether `content` is still written (D1). If not, drop it from new
   rows and keep reading it for legacy ones.
2. `/dump` prints steps readably (D2).
3. Update `CLAUDE.md`: the "Sub-agent traces live on the tool message"
   bullet, the new events, the step module, the caps.
4. Close or update the `CONFIRMATIONS.md` entries created along the way.

**Outcome (2026-12-14):**

1. **D1:** already done in Phase 1 (steps only); nothing left. `flattenSteps` was never needed and was not written.
2. **`/dump` (D2).** `src/services/subagentTraceDump.ts` prints the traces of a tool message inside that message's section: one heading per agent (with its number of model calls and tool calls, and whether it has a final report), one per turn, numbered by position as on the page (the stored number is added when a retry made them differ), and the report's turn marked "final report". Each step is a labelled fenced block: reasoning, reply (as markdown), notice (with its tone), and each tool with its arguments, progress and FULL result, its state (finished, failed, or no result) and its image count. A trace saved before steps existed is printed as its flat text. The request body is read through `normaliseSubagentTrace`, so a malformed trace is skipped. The summary counts the traces. The turn grouping and numbering moved to `groupStepsByTurn` and `labelTurnGroups` (`subagentSteps.ts`), now shared by the page and the dump, and the fence helper to `src/services/markdownFence.ts`. Before this, `/dump` printed no traces at all. Covered by `tests/subagent-trace-dump.test.mjs` and a case in `tests/dump-route-provider.test.mjs`.
3. **`CLAUDE.md`:** the trace bullet now also covers `/dump`, and the phase tags were dropped from its feature descriptions.
4. **CONFIRMATIONS:** C-060 to C-063 stay open (they need a person and a browser); C-064 collects them into one session's checklist, with `/dump`.
5. **D3:** no cap, the owner's decision.

## 5. Decisions needed from the owner

| #   | Question                                                             | Recommendation                                 |
| --- | -------------------------------------------------------------------- | ---------------------------------------------- |
| D1  | Keep writing the flat `content` next to `steps`?                     | No; derive it with `flattenSteps` when needed. |
| D2  | Should `/dump` show steps or flat text?                              | Decided: steps, results in full.               |
| D3  | A cap on steps per trace, and its size?                              | Decided: no cap.                               |
| D4  | Keep the 300 px box, make it taller, or make it resizable?           | Resizable, with a taller default.              |
| D5  | Tool result preview size (2,000 chars proposed).                     | Confirm, or pick another number.               |
| D6  | Should the main chat's tool cards later use the same `ToolCallCard`? | Out of scope; revisit after Phase 2.           |

## 6. Risks

- **Database growth.** Steps with tool results are larger than today's
  text, and since D5 the full results are saved, so nothing bounds them but
  D3. A web page can be about 135,000 characters. Check the size of a real
  saved sweep before and after Phase 2, and how long such a conversation
  takes to open.
- **Drift between the live view and the saved trace.** Mitigated by the
  single shared `applySubagentStepEvent`, and by a route test asserting
  saved == live.
- **Render cost** with no virtualisation. Mitigated by collapsing turns, memo
  per step, and measurement in Phase 4.
- **Nested id collisions.** Mitigated by scoped lookup (never global).
- **Tests that cannot run locally.** The sub-agent loop, route and several
  other suites fail to load on Node 22 (jsdom ESM needs Node 24.9+); CI runs
  Node 24. Each phase must note which tests were not run locally, in
  `CONFIRMATIONS.md`.
