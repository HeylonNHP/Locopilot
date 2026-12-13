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

| Phase | Fixes                                                      | Main files                                                                             | Needs a decision |
| ----- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------- |
| 1     | Dropdowns offer levels a model does not take               | new level-discovery service, `/api/models`, `ReasoningEffortSelector`, `SettingsModal` | No               |
| 2     | Unsupported levels: fail with the error (owner's decision) | `openaiCompatibleAdapter.ts`, `reasoningRequiredCache.ts`                              | Yes              |
| 3     | Ollama ignores every level                                 | `ollamaAdapter.ts`                                                                     | No               |
| 4     | "Off" means different things on different calls            | `chatConfig.ts`, chat / compact / title routes, `subAgentTool.ts`                      | **Yes**          |
| 5     | Prompt-loop judge and critic get no level (optional)       | `promptLoop.ts`, chat route                                                            | **Yes**          |

Each phase can ship without the others. Phase 3 uses Phase 1's lists when
they are there. Phase 4
should land after 2 and 3, because it sends more `none` and `think` traffic into
the paths they harden.

## Phase 1 — Level discovery and dropdowns

`GET /api/models` reads each model's levels and attaches them to its list entry
(`reasoningLevels`), so there is no new route. The server also remembers them per
(base URL, provider, model) (`peekReasoningLevels`); no remaining phase uses
that, so it can be removed.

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

## Phase 2 — Unsupported levels fail with an error

**Owner's decision (2026-12-13):** when a model does not take the selected level,
let the request fail with the provider's error. Do not swap in another level,
before sending or on retry. The level-mapping work planned here is dropped, so
llama.cpp keeps answering 400 to Minimal, Medium and Max on `Qwen4`; its message
names the supported levels.

**Still open:** the existing mandatory-reasoning retry
(`retryWithReasoningEnabled`, built 2026-12-09) swaps `none` for `low`. Keep it,
so compaction works on such models, or remove it so they fail too? If it stays,
`withKnownReasoningRequirement` should treat `none` like `off`, which saves a
rejected request each time.

## Phase 3 — Ollama top-level `think`

**Built and checked live 2026-12-13.**

1. The level is sent in the top-level `think` field, as picked; `options.think`
   is gone.
2. A model without the thinking capability answers 400 `does not support
thinking` to `think: true` or a level. The adapter retries once without
   `think` and remembers the model for 5 minutes. No `/api/show` probe per turn.

**Owner's decision (2026-12-13):** Locopilot does not check or reject the level.
The dropdowns show the supported levels (phase 1), and anything else is left to
Ollama. Live, Ollama Cloud rejected `minimal` and `xhigh` on `gpt-oss:20b` with
400 `invalid think value`, and accepted the unlisted `max`.

**Tests:** payload for each level; the retry, streaming and non-streaming; a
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
