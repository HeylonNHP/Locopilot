# Plan: context-window usage popover — remaining work

Status (2026-12-16):

- **MVP shipped** in `c2b7715` (2026-12-15): the status-bar token readout is a
  button that opens a popover with the breakdown of the last completed turn.
  See the 2026-12-15 entry in `docs/CHANGELOG.md`.
- **On-demand measurement shipped** in `68be0b9` (2026-12-16):
  `GET /api/context-breakdown` and the popover fetches it on open / Refresh.
  See the 2026-12-16 entry in `docs/CHANGELOG.md`.
- **Live verification still open** (CONFIRMATIONS **C-067**): no completed turn
  has been seen feeding the popover in the real app, and the route has not
  been called against a live dev server yet.
- Everything below is NOT built yet. Line numbers drift; search for the named
  symbols instead.

## 1. What the feature is (context you need)

Clicking the token text in the bottom status bar (`StatusBar.tsx`) opens a
small popover (`ContextUsagePopover`) that shows where the context window's
**input** tokens went.

```
Context window                        58.1k / 1.0M (5.8%)
[■■■■■▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒|buffer|         free        ]  ← tick = auto-compaction trigger
■ Messages                13.9k   1.4%
■ System prompt            6.0k   0.6%
■ Skills                     682   0.1%
■ System tools            11.8k   1.2%
■ MCP tools               16.1k   1.6%
■ Other                    9.6k   1.0%
┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄
▨ Autocompact buffer      46.3k   4.6%
□ Free space             895.6k  89.6%
Estimated from local token counts               [Refresh]
Auto-compacts at 953.7k (95.4%)
```

### Data flow (two sources, one shape)

1. **Store snapshot (measured)** — after each completed turn the chat route
   computes a snapshot and attaches it to the `done` SSE event as
   `tokenStats.contextBreakdown`. It is persisted as JSON in
   `sessions.last_context_breakdown`, parsed for `GET /api/sessions/[id]`
   (`lastTokenStats.contextBreakdown`) and stripped from session-list
   responses (`toPublicSession`). Cleared by every compaction path (the
   Messages slice is stale).
2. **On-demand snapshot (estimated)** — `GET /api/context-breakdown` measures
   the current state whenever the popover opens and on Refresh. There is no
   provider prompt count for a request that was not sent, so `estimated` is
   always `true` and `usedTokens` is the sum of the slices.

The popover shows the store snapshot immediately, asks the endpoint on open,
prefers the fetched snapshot once it lands, discards a fetched estimate if a
newer store snapshot arrived during the request, refetches when a compaction
clears the snapshot while it is open, and falls back to a degraded view (In
use / Free space + "The itemised breakdown appears after the next reply" or
"Measuring the context window…") when it has nothing else.

### Invariants (do not break)

- `sum(slices.tokens) === usedTokens`. A provider count larger than the
  measured slices leaves a residual in `other`; measured slices larger than
  the provider count are scaled down to fit.
- `usedTokens + bufferTokens + freeTokens === limitTokens` when
  `limitTokens > 0` and `usedTokens <= limitTokens`. Over the limit, buffer and
  free clamp to 0.
- `usedTokens` is the **input** count (`promptEvalCount`), not `totalTokens`
  (which includes the reply).
- The page computes nothing about the window. It renders the server's numbers
  and formats them. `tests/context-window.test.mjs` pins rules on the client
  files (no `Math.min` on the window, no `DEFAULT_NUM_CTX`); check it before
  adding arithmetic to the popover or `contextUsageFormat.ts`.
- A slice is only shown when it has tokens, except Messages (0 is a
  measurement). `other` is hidden at 0.

### File map

| File                                                                                                  | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/types/contextBreakdown.ts`                                                                       | `ContextBreakdown`, `CONTEXT_SLICE_KEYS`, `ContextBreakdownResponse`, `isContextBreakdown` (shape validator used by storage parse and the endpoint body).                                                                                                                                                                                                                                                                                             |
| `src/services/contextBreakdown.ts`                                                                    | Server-only measurement. `buildContextBreakdown` (**pure** reconciliation + window partition), `computeTurnContextBreakdown` (measures prompt, skills split-out, tools split native/MCP by the `mcp__` prefix, conversation), `splitToolsByKind`, `measureSkillsTokens`, `parseStoredContextBreakdown`.                                                                                                                                               |
| `src/app/api/context-breakdown/route.ts`                                                              | `GET` on-demand endpoint. Resolves config/provider/window (`resolveNumCtx`), builds the system prompt (`createSystemPrompt`, vision from cache only — no metadata probe), builds the merged tool list (`TOOLS` + `getMCPToolsForRequest`, redaction-state tweak, **minus `config.tools.disabledMain`**), reads messages with `loadSessionMessagesForCounting`, calls `computeTurnContextBreakdown` with `usedTokens: 0`. Errors mirror `/api/numctx`. |
| `src/app/api/chat/route.ts`                                                                           | In the `done` path: computes the measured snapshot (tools filtered by `requestContext.disabledMainTools`) and sends it on `done.tokenStats.contextBreakdown`; `SessionTokenStats.contextBreakdown` present → replaced, absent → left alone, `null` → cleared.                                                                                                                                                                                         |
| `src/app/api/compact/route.ts`, `src/app/lib/sseRouting.ts`, `src/app/hooks/slashCommands/compact.ts` | Clear the snapshot on compaction (server write + client `SET_TOKEN_STATS` with `contextBreakdown: null`).                                                                                                                                                                                                                                                                                                                                             |
| `src/services/history.ts`                                                                             | `sessions.last_context_breakdown` column (`addColumnIfMissing`), `updateSessionMessages` write logic, `clearSessionTokenStats`, `toPublicSession`, `loadSessionMessagesForCounting` (lightweight: no `subagent_traces` parse, no sanitise, drops display-only tool rows).                                                                                                                                                                             |
| `src/app/lib/contextBreakdownClient.ts`                                                               | Client fetch: `contextBreakdownRequestUrl`, `parseContextBreakdownBody`, `fetchContextBreakdown` (injectable fetch, AbortSignal, all failures → `null`).                                                                                                                                                                                                                                                                                              |
| `src/app/lib/contextUsageFormat.ts`                                                                   | Pure formatting/geometry: token labels (`13.9k`), share labels, bar segments (`contextBarSegments`), trigger tick (`contextTriggerPct`), `contextRows`.                                                                                                                                                                                                                                                                                               |
| `src/components/ContextUsagePopover/`                                                                 | The popover (portal + click-outside + anchor pattern shared with the StatusBar selectors) and its SCSS.                                                                                                                                                                                                                                                                                                                                               |
| `src/components/StatusBar/StatusBar.tsx`                                                              | Token readout is a `<button>`; passes `tokenStats?.contextBreakdown`, `totalTokens`, `tokenLimit`, `currentSessionId`, `model`, `activeProviderId`.                                                                                                                                                                                                                                                                                                   |
| `src/app/lib/chatStore.ts`, `src/types/sse.ts`, `src/app/hooks/useDataLoaders.ts`                     | `contextBreakdown` on `SseTokenStats` and in both `tokenStats` types; reload merges it from `lastTokenStats.contextBreakdown` (explicit `null` clears a stale one).                                                                                                                                                                                                                                                                                   |

### Endpoint contract (`GET /api/context-breakdown`)

Query (all optional): `sessionId` (strict positive integer; present-but-invalid
→ 400, unknown session → 404, absent/blank → empty conversation), `model`,
`providerId` (default: saved `config.model` / `config.activeProviderId`).

- 200 `{ breakdown, model, providerId }`.
- 400 `No model is selected.` / `The provider "X" is not configured.` /
  `No configured provider matches this request.` /
  `Invalid session ID. Must be a positive integer.`
- 404 `Session with id N not found.`
- 503 unreadable `config.json` (same message as `/api/numctx`).
- 500 `Failed to measure the context breakdown: …`.

No LLM call. May probe the provider for the model maximum (cached, 10 s
ceiling) and connects enabled MCP servers for the tool list (5 s deadline per
call).

### Checks to run before calling any phase done

```bash
cd /mnt/Secondary/git/Locopilot
npx tsc --noEmit
npx eslint <changed files> && npx prettier --check <changed files>
npx cross-env NODE_OPTIONS="--experimental-vm-modules --no-warnings" npx jest \
  tests/context-breakdown tests/context-breakdown-client tests/context-breakdown-route \
  tests/context-usage-format tests/sse-routing tests/chat-store tests/context-window \
  tests/session-order tests/session-model-selection tests/recent-files-store \
  tests/compact-receipt tests/compact-abort-route tests/message-memo \
  tests/chat-route-pair-gates tests/subagent-traces tests/subagent-compaction-history
```

As of `68be0b9`: 18 suites, 586 tests pass. The full `npm test` suite has
known environment failures on some machines (see `docs/CHANGELOG.md` entries;
browser/Playwright suites etc.) — run the touched suites, not just the full
suite, and say what you ran.

Test notes that matter when extending the suites:

- `tests/context-breakdown-route.test.mjs` runs the REAL route handler in a
  temp cwd with a temp HOME and `LOCOPILOT_HOME` pointed at an empty folder —
  `skillManager` uses `import * as os`, so `jest.spyOn(os, 'homedir')` does
  NOT redirect its skills scan; without `LOCOPILOT_HOME` the test loads the
  developer's real skills. The suite also stops the MCP watcher/client manager
  before restoring the home and stubs `jsdom`.
- `tests/context-breakdown.test.mjs` holds the pure math + measurement
  invariants; `tests/context-breakdown-client.test.mjs` the URL/parser/fetch
  behaviour; `tests/context-usage-format.test.mjs` the labels/bar/rows.
- UI checks so far were done with the real component bundled by esbuild into
  a throwaway harness (in an ignored dir, deleted afterwards) and rendered in
  headless Chromium via Playwright — see the CHANGELOG 2026-12-16 entry.
  `tests/helpers/browserHarness.mjs` is the reusable version.

## 2. Remaining work, in order

**Next up, in plain English:**

1. **Prove it works by hand** — use it in the running app with a real chat
   message, a reload, a compaction and a fresh chat. No code (Phase 0).
2. **Polish pass** — hover linking between the bar and the rows, a "Compact
   now" button, a tooltip on the compaction marker, and better "refreshing /
   out of date" feedback, plus a decision on whether the fresh estimate should
   replace the measured numbers on every open (Phase 1).
3. **Drill-down** — let the rows expand to show which tool / server / skill is
   actually eating the window; split deferred MCP tools; a compaction-summary
   row (Phase 2).
4. **Cleanup and nice-to-haves** — fewer repeated MCP rebuilds, robustness
   nits, and later ideas like live updates while streaming (Phases 3–4).

Each phase is a checklist; tick items off as they are done and record live
verification results in `CONFIRMATIONS.md` (C-067).

### Phase 0 — close the verification gap (C-067), no code — **do this first**

Everything so far was tested in pieces (route handler in-process, popover in a
headless browser with fake data). Nobody has used it with a real turn in the
running app yet. This can invalidate assumptions for everything below.

- [ ] Run a live dev server from this repo (port 3001 was stopped; the server
      on 3000 is an older build without the new route).
- [ ] Send one message on a model that reports `prompt_eval_count` and wait
      for the reply. Click the token readout: rows must sum to the headline
      used count and `used + buffer + free` to the window. (The headline uses
      the INPUT count, so it can differ from the status-bar badge, which uses
      `totalTokens` = prompt + reply.)
- [ ] Reload the conversation: the popover shows the stored snapshot.
- [ ] Run `/compact`: the popover shows the compacted rows (estimated) without
      waiting for a reply.
- [ ] Open a fresh chat and click the token readout: the system prompt /
      skills / tools rows appear after "Measuring…".
- [ ] Change the context size with `/ctx` and press Refresh: limit and free
      space update.
- [ ] Check both themes, keyboard (Enter opens, Escape closes and returns
      focus), and a narrow window (the popover stays inside the viewport).
- [ ] Confirm `GET /api/context-breakdown?sessionId=<real id>` returns 200 in
      the network tab and that `sessions.last_context_breakdown` is written
      after a turn (`SELECT length(last_context_breakdown) FROM sessions ORDER BY updated_at DESC LIMIT 3`).
- [ ] Record the outcome in CONFIRMATIONS C-067 and move what passed to
      _Confirmed_.

Done when: every box above is ticked and C-067 is updated with the result.

### Phase 1 — polish (v1.1)

Small, independent items. Each is a separate commit candidate.

- [ ] **Hover cross-highlight.** Hovering a bar segment highlights its row and
      vice versa (LibreChat/Cursor pattern). Implementation: local `hoveredKey`
      state in `ContextUsagePopover`; segments and rows get a class when
      `key === hoveredKey` (`onMouseEnter`/`onMouseLeave`); needs keys for
      `buffer`/`free` as well. No new pure helper needed beyond the existing
      key sets.
      Done when: hovering either side highlights the other, on both themes,
      with no stuck highlight after the pointer leaves the popover.
- [ ] **"Compact now" button.** Footer button that runs the same path as the
      `/compact` slash command (read `src/app/hooks/slashCommands/compact.ts`
      for `checkCanCompact`: not streaming, not already compacting, a model is
      chosen, more than one message — disable or hide the button when those
      fail; a confirmation dialog is what Cline does). After success the store
      snapshot is cleared and the popover refetches (already wired). Needs
      **decision D2**.
      Done when: the button compacts through the same command code path, is
      unavailable when compaction is not allowed, and the popover shows the
      compacted numbers afterwards.
- [ ] **Trigger tick affordance.** `.context-usage-bar-trigger` has
      `pointer-events: none`, so its `title` never shows. Either make the tick
      hoverable (small hit area, tooltip "Auto-compacts at …") or drop the
      title and rely on the footer line. Keep the footer line either way.
      Done when: the trigger value is readable on hover or in the footer, not
      both missing.
- [ ] **Stale/refreshing feel.** After a failed refresh the old snapshot stays
      up with only "Could not refresh the breakdown." Consider a subtle stale
      marker and a client-side timeout (e.g. `AbortSignal.timeout(20_000)`
      combined with the fetch signal) so the Refresh button cannot sit
      disabled if the server is wedged on an MCP connect. Needs **decision
      D1** for the measured-vs-estimated flip on open.
      Done when: a hung request can no longer trap the button in "Refreshing…"
      and a failed refresh is clearly distinguishable from fresh numbers.
- [ ] Decide **D1** (keep measured numbers unless something changed, vs the
      current always-replace-with-estimate) and implement the choice.

Done when: the four items above are ticked, each verified in the browser in
light and dark themes, and the suite list at the top of this document passes.

### Phase 2 — drill-down (v1.2), the actionable payoff

The rows say _that_ System tools cost 11.8k; they do not say _which_ tool.
Expandable rows are what turn the popover from a thermometer into a tool for
reducing context.

- [ ] **Per-tool / per-server / per-skill sizes.** System tools sorted desc;
      MCP tools grouped per server with a subtotal; Skills one by one. The
      data must come from the server: `computeTurnContextBreakdown` already
      measures the JSON of each list and would need to return per-item counts
      (or the endpoint takes `?detail=tools`). Needs **decision D3** for the
      payload shape. Do NOT persist per-item details in
      `sessions.last_context_breakdown` — slices only — unless the size is
      measured.
      Done when: expanding a row shows itemised sizes that sum to that row.
- [ ] **MCP deferred vs full split.** With `config.mcpToolSearch === true` or
      `toolCount > MCP_TOOL_SEARCH_THRESHOLD` (20), `getMCPToolsForRequest`
      returns cheap stubs (`mcpToolStubToOllamaTool`, descriptions cut at 100
      chars, empty `properties`) instead of full schemas. `MCPToolsForRequest`
      exposes `{ toolCount, definitions }`, not `enableSearch` — compute it
      the same way the route does (`forceSearch || toolCount > threshold`) or
      add it to the returned type. Planned display: a second row "MCP tools
      (deferred)" in the same hue with a hatched fill (LibreChat style), or
      one row labelled "MCP tools (deferred)" when all are stubs. Needs
      **decision D4**.
      Done when: a Tool Search–on setup shows the stub cost separately from
      full schemas.
- [ ] **Compaction summary row.** After a compaction the summary is one
      assistant message starting with `SUMMARY_PREAMBLE`
      (`src/services/compact/constants.ts`, written in
      `src/services/compact/orchestrate.ts`). Either classify by that prefix
      in the server measurement (cheap, brittle if the preamble changes) or
      add an explicit `origin`/`kind` field to `ChatMessage` (better; needs
      persistence + `isChatMessage` + history load/save changes). Needs
      **decision D5**.
      Done when: a compacted conversation shows the summary's tokens as their
      own row instead of inside Messages.
- [ ] **Images / attachments / thinking rows.** - [ ] Images: already counted at a flat `IMAGE_TOKEN_ESTIMATE` (1024,
      `src/constants.ts`) per image in `tokenizer.ts`; summing
      `message.images.length * 1024` is trivial. Calibration skips image
      requests, so label as an estimate. - [ ] Text/PDF attachments: currently inlined into the user message
      `content` in `resolveAttachments`
      (`src/app/hooks/useChatStream.ts`) with no metadata left behind; a
      row needs structured attachment info recorded on the message at
      attach time (and tolerated by persistence/compaction). - [ ] Thinking: `ChatMessage.thinking` is counted by the local tokenizer
      but the OpenAI-compatible wire format omits it; provider-dependent,
      label as an estimate or skip.
- [ ] **Degraded-view copy** for the post-compaction moment when a refetch is
      in flight (currently "Measuring the context window…" / "The itemised
      breakdown appears after the next reply.").

Done when: the rows can be expanded to explain the big slices, and the
compaction summary and images are visible as their own slices (attachments if
metadata is added).

### Phase 3 — performance and robustness leftovers (from the 2026-12-16 review)

None of these are blockers; each was deliberately deferred from the on-demand
commit.

- [ ] **MCP list is rebuilt on every popover open.** `getMCPToolsForRequest`
      calls `connectAllEnabled(5000)` and rebuilds stubs/definitions each time.
      Consider a short-lived cache of the merged tool list keyed by the
      relevant config (`mcpToolSearch`, `redactSecrets`,
      `tools.disabledMain`) and the MCP manager's connection generation,
      invalidated on config/MCP changes; at minimum keep the popover's loading
      state visible (already done).
- [ ] **Route ignores `request.signal`.** Closing the popover aborts the fetch
      on the client, but the route keeps probing/connecting. Acceptable today;
      if MCP connect proves slow, pass `request.signal` into the probe/MCP
      work where the APIs allow.
- [ ] **Response envelope is discarded.** `parseContextBreakdownBody` ignores
      `model`/`providerId`; if abort races ever matter, have the client drop a
      response whose selection differs from what it asked for, or drop the
      envelope fields.
- [ ] **Provider fallback divergence.** The route falls back to
      `config.activeProviderId` when `providerId` is omitted (same as
      `/api/numctx`), while a chat turn with no provider id resolves by model
      name and then the first provider. A legacy conversation with
      `provider_id = null` can therefore be measured against a different
      provider than the turn uses (the `useDataLoaders` reconciler narrows
      this). Match the route to the chat route's resolution or document why
      it follows `/api/numctx`.
- [ ] **`storeBreakdownRef.current = breakdown` during render** — latest-ref
      pattern; move to a layout effect if React concurrency concerns arise.
- [ ] **`isContextBreakdown` docs vs SSE** — `done.tokenStats` is trusted by
      type, not validated; either run the validator on the SSE payload or keep
      the doc comment scoped to storage + endpoint (already scoped).
- [ ] **Persisted snapshot can be stale after a model/window change while the
      popover is closed.** On open the fetch fixes it; the store snapshot (and
      any other reader) is old until then. If a future reader needs the
      persisted one to be current, record the `model`/`limitTokens` it was
      measured for.

### Phase 4 — nice-to-have (v1.3)

- [ ] **Live updates while streaming.** The `status` event during streaming
      carries an estimated `tokensUsed`; the popover could show "thinking…"
      progress between turns. Cost/benefit is questionable — the snapshot is
      correct after `done`.
- [ ] **Jump links / actions on heavy rows** — `/mcp`, skills settings
      (Claude Code `/context` style) beside the rows that have a management
      screen.
- [ ] **Editable auto-compact threshold** (Cline style: click the bar to move
      the trigger). Would need to write a compaction setting, which does not
      exist; only `computeCompactionReserveTokens`'s constants do today.
- [ ] **Plan/quota usage section** (the Claude screenshot's "Plan usage") —
      N/A: Locopilot has no quotas.
- [ ] **Memory / CLAUDE.md / subagent-definition rows** — those features do
      not exist in Locopilot yet; revisit if they are added.

## 3. Open decisions for the owner

- **D1 — On open, should the fetched estimate replace a measured snapshot?**
  Today it does (when nothing changed, the footer flips from "Measured on the
  last reply" to "Estimated from local token counts" and the headline changes
  slightly because local counts omit provider framing / use the slices' sum).
  Alternative: keep the store snapshot when it is for the same
  model/provider/window, and only use the fetched snapshot when it differs or
  the store snapshot is missing; or show both provenance and fetched together.
- **D2 — Should the popover have a "Compact now" button?** If yes: which
  confirmation, and should it use the compaction model selection exactly as
  `/compact` does?
- **D3 — Drill-down payload shape.** Per-item detail in the same breakdown
  response (bigger payload every open), behind `?detail=tools` (second
  request only when a row is expanded), or a separate endpoint. And: persist
  slices only, never per-item detail, in `sessions.last_context_breakdown`.
- **D4 — Deferred MCP tools display**: separate hatched row, suffix label, or
  a tooltip on the MCP row.
- **D5 — Message classification**: string-prefix detection of `SUMMARY_PREAMBLE`
  (no schema change) vs an explicit `ChatMessage.origin`/`kind` field
  (cleaner, needs DB column + guard + load/save changes).

## 4. Context you will need (pointers)

- **CLAUDE.md** — Session & Token Management: the "Context-usage breakdown
  popover" bullet (the architecture summary), the "The page shows the server's
  context window and computes nothing" bullet (pinned client rules and
  `tests/context-window.test.mjs`), "How conversation compaction works" and
  the auto-compact trigger (reserve = 25 % clamped, `computeCompactionTriggerTokens`).
- **CONFIRMATIONS.md** — C-067 (live verification still open), and the 2026-11-18 note "Importing the chat route in a test starts the developer's real MCP servers" (the homedir / `LOCOPILOT_HOME` trap for skills and MCP config in route tests).
- **docs/CHANGELOG.md** — entries 2026-12-15 and 2026-12-16 describe exactly
  what shipped and how it was verified.
- **Research that shaped the design** (not saved as a doc; summarised here):
  Claude Code `/context` (Messages, System tools, System prompt, Skills, MCP
  tools (deferred), System tools (deferred), Autocompact buffer, Free space;
  block grid for 200k/1M windows), Cursor (ring trigger → segmented bar +
  list; hover cross-highlight), LibreChat (288 px popover, segmented meter +
  rows, deferred = same hue hatched, free row = bare track), Cline (draggable
  compaction threshold), Hermes (status-bar "Context" button, 100-cell grid,
  provenance labels), Open WebUI / OpenCode / Aider / Codex (text counters and
  `/status`; the denominator-staleness and double-denominator bugs those tools
  hit). The two lessons baked into this implementation: rows must reconcile,
  and `used` must be the provider's input count with one clearly named
  denominator.
- **Test helpers**: `tests/helpers/fakeClock.mjs`, `tests/helpers/browserHarness.mjs`
  (esbuild + Chromium), `tests/helpers/withContext.mjs`. Route tests use the
  in-process import pattern from `tests/dump-route-provider.test.mjs`.
- **Known environment notes**: Jest is native ESM (`--experimental-vm-modules`);
  importing the chat route in a test needs an empty home (see above); Playwright
  Chromium build 1255 is installed here; the full `npm test` run has known
  failing suites unrelated to this feature — say what you ran.
