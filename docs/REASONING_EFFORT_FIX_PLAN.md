# Reasoning effort fixes — plan

Status: **phase 1 built** (2026-12-13), data checked live, dropdowns not yet seen in a browser; phases 2 to 5
proposed. Branch: `dev`.

The evidence for every defect below is in `CONFIRMATIONS.md`, entries C-054
(open) and C-055 (confirmed).

## Rules for every phase

1. Each phase ships and reverts on its own.
2. Each phase has its own tests, `CLAUDE.md` update, `docs/CHANGELOG.md` entry
   and C-055 update.
3. A live check sends requests with the owner's provider keys. Ask first.

| Phase | Fixes                                                         | Main files                                                                             | Needs a decision |
| ----- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------- |
| 1     | Dropdowns offer levels a model does not take                  | new level-discovery service, `/api/models`, `ReasoningEffortSelector`, `SettingsModal` | No               |
| 2     | llama.cpp 400 on unsupported levels; repeated retry at `none` | `openaiCompatibleAdapter.ts`, `reasoningRequiredCache.ts`                              | No               |
| 3     | Ollama ignores every level                                    | `ollamaAdapter.ts`                                                                     | No               |
| 4     | "Off" means different things on different calls               | `chatConfig.ts`, chat / compact / title routes, `subAgentTool.ts`                      | **Yes**          |
| 5     | Prompt-loop judge and critic get no level (optional)          | `promptLoop.ts`, chat route                                                            | **Yes**          |

Each phase can ship without the others. Phases 2 and 3 use Phase 1's lists when
they are there, and fall back to their own error retries when not. Phase 4
should land after 2 and 3, because it sends more `none` and `think` traffic into
the paths they harden.

## Phase 1 — Level discovery and dropdowns

`GET /api/models` reads each model's levels and attaches them to its list entry
(`reasoningLevels`), so there is no new route. The server also remembers them per
(base URL, provider, model) for phases 2 and 3 (`peekReasoningLevels`).

| Provider   | Source (read live 2026-12-13)                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------ |
| Ollama     | `/api/show` → `thinking.values` (strings and booleans), `thinking.default`                             |
| llama.cpp  | `/props?model=…&autoload=false` → `chat_template_caps.reasoning_effort_levels`; needs the model loaded |
| OpenRouter | `/v1/models` → `reasoning.supported_efforts`, `reasoning.mandatory`                                    |
| NVIDIA     | publishes none: always unknown                                                                         |

- **When the list cannot be fetched, show the full list** as a placeholder
  (XHigh hidden for Ollama). This covers a failed request, a provider or older
  server without the field, and an unloaded llama.cpp model. A failure never
  empties or disables a dropdown.
- When the list is known, show only those levels, plus Off.
- Offer `none` unless the model cannot turn reasoning off (`mandatory: true`, or
  an Ollama list without `false`). llama.cpp's list omits `off`, but `none` was
  accepted, so it stays. A model that is `mandatory` but publishes no list gets
  the placeholder.
- Ollama: XHigh is shown when the list has it (`beam`, `minimax-m3.1-flash`).
- A list that names no level (on/off only) gets the placeholder.
- A saved level that is not in the list stays selectable, marked "(not supported
  by this model)". Nothing maps it before phases 2 and 3.
- The model list is fetched when the page loads and after a provider is added. A
  llama.cpp model loaded later shows the placeholder until a reload.

**Tests:** `tests/reasoning-levels.test.mjs`: one parser case per source shape;
no list and failed requests; the mandatory and Ollama cases.

**Done when (live):** the dropdown for a loaded `Qwen4` shows Off, None, Low,
High and XHigh, and an NVIDIA model shows the full list.

## Phase 2 — OpenAI-compatible level negotiation

Both fixes sit in the same retry chain (`retryWithReasoningEnabled ??
retryWithoutSamplingParams`), in the streaming and non-streaming paths.

1. `withKnownReasoningRequirement` treats `none` the same as `off`.
2. When Phase 1 knows the model's levels, map to them before sending.
3. On a 400 that lists the supported levels, retry at the nearest one, cache the
   list per (base URL, provider, model), and map the level before later calls.
   - Parse both observed shapes: llama.cpp `supported levels: low, high, xhigh`,
     and NVIDIA ``unknown variant `max`, expected one of `none`, …``.
   - Nearest means by position in `REASONING_EFFORTS`; a tie goes **lower**
     (`medium` → `low`).
   - `none` is never mapped to a real level by this step. A model that requires
     reasoning is handled by the existing mandatory-reasoning retry.
4. This retry runs before the sampling-parameter retry, so a request that
   carries `temperature` does not waste a call.
5. Add the diagnostic phase to `debugLogger.ts`.

**Tests:** extend `tests/openai-reasoning-required.test.mjs`: `none` with a
cached requirement; each 400 shape; the mapping table; the second call goes out
already mapped; streaming and non-streaming.

**Done when (live):** llama.cpp `Qwen4` accepts a turn set to Minimal, Medium
and Max.

## Phase 3 — Ollama top-level `think`

1. Send the level in the top-level `think` field; remove `options.think` and the
   comment that says `max` is rejected. When Phase 1 knows the model's values,
   send `xhigh` as `xhigh` if listed (today it becomes `max`), and map an
   unlisted level to the nearest one.
2. A level string counts as "thinking requested", so Ollama answers 400
   `does not support thinking` for a model without that capability. Retry once
   without `think` and cache the model as non-thinking. This is in the adapter,
   so every caller gets it, and no `/api/show` probe is needed per turn.
3. On `invalid think value` (possible on an older local runner sent `max`),
   retry with `high`.
4. Read the 400 body after `logOllamaBadRequest`, which turns the error stream
   into a string.

**Tests:** payload for each level; both retries, streaming and non-streaming; a
400 for another reason is rethrown unchanged.

**Done when (live):** through the adapter, `gpt-oss:20b` uses clearly fewer
output tokens at `low` than at `high`, and a non-thinking model still answers
with a level selected.

## Phase 4 — One meaning for "Off" (decision needed)

Today "Off" sends `medium` or `think: true` on the main chat (through the
Thinking toggle), `none` or nothing from sub-agents, and nothing from
compaction. `chatConfig.ts` says Off is forced off;
`docs/PER_CONVERSATION_REASONING_PLAN.md` says it is normalised away at the
adapter boundary.

**Question for the owner:** which should Off mean?

- **A (recommended): explicit off on every call.** Off does what its label says.
  The Thinking toggle then has no effect and is removed. Users on default
  settings lose the `medium` / `think: true` they get on the main chat today,
  and request bytes change once, which resets the prompt cache.
- **B: "follow the Thinking toggle" on every call,** including sub-agents,
  compaction and titles. Nothing changes for the main chat, but the label should
  say something other than "Off", and only None is a true off.

Work for A: `forwardableReasoningEffort` maps `off` to `none`; sub-agents and
both title paths use it too; remove the toggle; change the assertion in
`tests/compact-budget.test.mjs` that expects `off` → `undefined`.

Work for B: one shared helper resolves (level, toggle) and every call site uses
it; sub-agents, compaction and titles receive the toggle.

Either way, fix the comment in `contentCompactor.ts` that says `think: false`
sends `low` (it sends `none`).

**Done when:** a test captures the request from the main chat, a sub-agent,
compaction and both title paths, and all agree for every level.

## Phase 5 (optional) — Prompt-loop judge and critic

They send no level, so the model's default applies. **Question for the owner:**
should they use the main model's level, or be fixed at off?

## Not covered

- Whether NVIDIA and OpenRouter act differently at `low`, `high` and `max`
  (C-054).
- The browser-to-server leg has not been exercised by hand (C-023).
