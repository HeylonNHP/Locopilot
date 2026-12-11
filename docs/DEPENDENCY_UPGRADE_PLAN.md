# Plan: the remaining dependency upgrades

> Saved so it survives conversation compaction. Companion to `CONFIRMATIONS.md` C-036.

Status: **the in-range refresh is done** (2026-11-21, uncommitted on `dev`). Every
MAJOR upgrade is still outstanding. This document says what is left, why each one is
blocked, and how to verify each one when it is taken.

## Where things stand

The in-range refresh is applied to `package-lock.json` only — no `package.json` range
changed for it, so `npm ci` reproduces it exactly. Twenty packages moved to the newest
version their existing `^` range allows:

| Package                                  | From    | To                                                                       |
| ---------------------------------------- | ------- | ------------------------------------------------------------------------ |
| `@eslint/js`                             | 9.39.4  | 9.39.5                                                                   |
| `@next/eslint-plugin-next`               | 16.3.8  | **16.4.6** (now matches the installed `next` 16.4.6 — it did not before) |
| `@types/node`                            | 25.9.4  | 25.9.9                                                                   |
| `@types/react`                           | 19.2.17 | 19.3.0                                                                   |
| `@types/react-dom`                       | 19.2.3  | 19.3.0                                                                   |
| `dompurify`                              | 3.4.17  | 3.4.18                                                                   |
| `eslint`                                 | 9.39.4  | 9.39.5                                                                   |
| `eslint-plugin-no-relative-import-paths` | 1.6.1   | 1.7.3                                                                    |
| `eventsource-parser`                     | 3.1.0   | 3.1.1                                                                    |
| `isomorphic-dompurify`                   | 3.18.0  | 3.19.0                                                                   |
| `openai`                                 | 6.48.0  | 6.49.0                                                                   |
| `pino`                                   | 10.3.1  | 10.4.0                                                                   |
| `playwright`                             | 1.61.1  | 1.65.1                                                                   |
| `react`                                  | 19.2.7  | 19.3.1                                                                   |
| `react-dom`                              | 19.2.7  | 19.3.1                                                                   |
| `react-zoom-pan-pinch`                   | 4.2.0   | 4.4.0                                                                    |
| `sass`                                   | 1.101.0 | 1.108.2                                                                  |
| `tsx`                                    | 4.23.0  | 4.23.15                                                                  |
| `typescript-eslint`                      | 8.62.0  | 8.73.0                                                                   |

Two `package.json` changes came with it, both deliberate:

- **`prettier` is pinned to `~3.8.5`** (was `^3.8.4`). See "Prettier" below.
- **`undici` is no longer a direct dependency.** Nothing in `src/`, `scripts/` or
  `tests/` imports it — the only mention is a comment in
  `src/app/hooks/slashCommands/compact.ts`. It is still installed, transitively, via
  `cheerio` and `jsdom`, so the runtime does not change. Declaring it directly was
  also what made `npm outdated` report `undici` 8.13.1 as pending; that upgrade is
  now a question for `cheerio`/`jsdom` rather than for this repository.

Verification of the refresh: `npx eslint . --max-warnings 0` passed, `npx tsc --noEmit`
passed (exit 0), `npm test` passed (100 suites, 2510 passed, 2 skipped), `npm run build`
passed, `npm audit` reported 0 vulnerabilities (also with `--include=dev`), `npm ci
--dry-run` reported the lockfile in sync with `package.json`, and `npm ls --depth=0`
reported no missing, invalid or unmet dependency. No runtime source file was touched.

## The three blockers

Everything remaining is a MAJOR upgrade, and each one falls into one of three groups.

### 1. CI runs Node 20, which is EOL

`.github/workflows/ci.yml:22` pins `node-version: '20'`. Node 20 reached end-of-life on
**2026-04-30** (`nodejs/Release/schedule.json`: `v20.end = 2026-04-30`; v22 ends
2027-04-30, v24 ends 2028-04-30). These majors declare `engines.node >= 22` and so
cannot be installed on the CI runtime at all:

| Package                 | Latest | `engines.node` |
| ----------------------- | ------ | -------------- |
| `openai`                | 7.62.0 | `>= 22.0.0`    |
| `chalk`                 | 6.0.1  | `>= 22`        |
| `better-sqlite3`        | 13.2.0 | `>= 22`        |
| `eslint-plugin-unicorn` | 80.0.0 | `>= 22.13`     |
| `eventsource-parser`    | 4.1.3  | `>= 22.12`     |
| `lint-staged`           | 17.6.1 | `>= 22.22.1`   |
| `undici`                | 8.13.1 | `>= 22.19`     |

`eslint` 10.15.0 itself declares `^20.19.0 || ^22.13.0 || >= 24`, so ESLint 10 alone
would install on Node 20 — but `eslint-plugin-unicorn` 80 requires `eslint >= 10.4` AND
Node `>= 22.13`, so the unicorn upgrade is gated on Node too.

**Clearing this is the first step for everything else.** Node **24** is the current LTS
(`v24.22.3`, Krypton, supported to 2028-04-30) and is what this machine already runs
(`node -v` → v24.11.0), so `'24'` is the better target than `'22'` — CI would finally
test the same runtime as local development.

### 2. TypeScript 7 is blocked by the linter, not by Node

`typescript` 7.0.2 is the `latest` dist-tag and its own `engines.node` is `>= 16.20.0`,
so Node is no obstacle. The obstacle is the linter: `typescript-eslint` 8.73.0 (the
newest published) declares `peerDependencies.typescript: ">=4.8.4 <6.1.0"`, and there
is no `typescript-eslint` 9.x published — the newest tags are `8.73.0` (`latest`) and
`8.73.1-alpha.11` (`canary`).

So TypeScript 7 cannot be adopted alongside the current linter setup at all. This one
waits on an upstream release, not on a decision here.

### 3. Installable today, but not verified in this pass

`image-type` 4 → 6 and `marked` 15 → 18 install on Node 20 and have no peer conflicts.
Their breaking changes are recorded below, but neither was actually run — they are the
cheapest to take and the most likely to be fine. `jsdom` 28 → 29 also installs on Node
20, but see the jsdom section: the registry's current `latest` is further ahead than
`npm outdated` reports, and it is Node-gated too.

## Prettier, and the CI check that is already red

Two separate things, easy to conflate.

**Prettier is held at 3.8.x on purpose.** Prettier 3.9 changed how a TypeScript union
is laid out: a union written one member per line is now collapsed onto a single line
when it fits, and short JSON arrays are collapsed too. This repository's committed
style is Prettier 3.8's output — checked by running each version against the tracked
tree: **3.8.5 agrees with the committed style, 3.9.10 and 3.10.1 both disagree**.
Taking 3.9+ reformats **28 tracked files** — 17 under `src/`, 6 test files, and 5
markdown documents:

```
type MCPConnectionStatus =
- | 'disconnected'
- | 'connecting'
- | 'connected'
- | 'error'
- | 'auth_required';
+ 'disconnected' | 'connecting' | 'connected' | 'error' | 'auth_required';
```

The reformat was applied locally and the whole suite still passed (100 suites, 2510
passed), but it is a visible layout change to 23 code files bundled into a dependency
refresh, so the range is pinned instead. Without the pin, a plain `npm install` pulls
3.10 and then reformats the tree through the `lint-staged` hook on the next commit —
the change would arrive unannounced.

**The `prettier --check .` CI step is already failing, and has been since run 5** —
long before any of this work. Every CI run from `43238088575` onward fails at that
step; the later ones fail only there, because the step short-circuits the rest of the
job (`tsc`, `npm test` and `npm run build` are all skipped after it). It fails on the
same 12 tracked files the 2026-11-21 CHANGELOG entry lists, and the refresh neither
added to that list nor shrank it.

Two of those 12 can never satisfy Prettier, whatever version is used:

- `tests/fixtures/compact-distill-shell.golden.json`
- `tests/fixtures/compact-summary-pipeline.golden.json`

They are written by the test harness with `JSON.stringify(written, null, 2)`, which
expands short arrays one element per line, while Prettier collapses them. Regenerating
them (`LOCOPILOT_TEST_WRITE_GOLDEN=1 npm test -- tests/compact-distill-shell`) produces
byte-identical output to what is committed, and Prettier still disagrees — confirmed
by diffing the regenerated file against Prettier's own output.

The other 10 are ordinary drift: `docs/COMPACTION_REFACTOR_PLAN.md`,
`docs/PROVIDER_PAIR_PLAN.md`, `src/app/lib/modelSwitchRegistry.ts`,
`src/services/compact/orchestrate.ts`, `src/services/compact/reduce.ts`,
`src/services/compactionSelection.ts`, `tests/compact-budget.test.mjs`,
`tests/compact-phases.test.mjs`, `tests/compact-trim.test.mjs`,
`tests/read-file-tool.test.mjs`.

**This is a standalone style commit, not part of any dependency bump:**

1. Add `tests/fixtures/*.golden.json` to `.prettierignore` — they are generated, so
   the formatter's opinion of them is not meaningful.
2. Reformat the remaining 10 files with Prettier 3.8.5 (`npx prettier --write`).
3. Optionally take Prettier 3.9/3.10 at the same time, which reformats the other 18
   files too, and then drop the `~3.8.5` pin.

Steps 1 and 2 alone turn the CI step green without touching any source file's
semantics. Step 3 is the layout change, and it is the owner's call.

## Per-package notes for the majors

### `openai` 6.49.0 → 7.62.0 — the highest-value one, and the riskiest

Blocked on Node ≥ 22. The adapter (`src/services/adapters/openaiCompatibleAdapter.ts`)
depends on three specific surfaces, all of which were checked against the 7.62.0
tarball and all of which still exist:

- `client.responses.create` — still present (`resources/responses/responses.d.ts:38-40`,
  `Responses extends APIResource`), with the same streaming and non-streaming overloads.
- `import type { ... } from 'openai/resources/responses/responses'` — the subpath is
  still in the exports map (`./resources/*`), and every type the adapter imports
  (`EasyInputMessage`, `FunctionTool`, `Response`, `ResponseCreateParamsBase`,
  `ResponseFunctionToolCall`, `ResponseInputItem`, `ResponseOutputItem`,
  `ResponseOutputMessage`, `ResponseReasoningItem`, `ResponseStreamEvent`,
  `ResponseTextConfig`) is still declared there.
- `import type { Stream } from 'openai/streaming'` — the subpath still exists
  (`./streaming`). Note it is **already** deprecated in v6 ("Import from
  `./core/streaming` instead"), so this is not a v7 regression.

The error classes the retry layer classifies on are **identical** between v6 and v7 —
`OpenAIError`, `APIError`, `APIConnectionError`, `APIConnectionTimeoutError`,
`RateLimitError`, `BadRequestError`, `AuthenticationError`,
`InternalServerError`, `PermissionDeniedError` and the rest are exported from the same
`./core/error.js` in both. `withRetryAround` and `isRetryableError` should therefore
be unaffected.

What v7 adds: `undici` becomes a **peer dependency** (`>=5 <9`) — npm installs peers
automatically, and `undici` 7.30.2 is already in the tree transitively.

**How to verify:** `npm install openai@7` then `npm test`, plus one live turn against a
configured provider (the key stays in `config.json`, never in a commit). Check that
`src/services/adapters/openaiCompatibleAdapter.ts`'s three imports resolve, that
`withRetryAround` still sees the error shapes it classifies, and that the retry still
honours `Retry-After` in both its seconds and HTTP-date forms.

### `eslint` 9.39.5 → 10.15.0 + `eslint-plugin-unicorn` 57 → 80

Blocked on Node ≥ 22.13 (because of unicorn). `eslint` 10 and `@eslint/js` 10.0.1
declare `^20.19.0 || ^22.13.0 || >= 24`, so ESLint 10 alone would install on Node 20.

**unicorn 57 → 80 is a large jump**: 127 rules become 379, and the recommended set is
reorganised rather than merely grown. `configs.recommended` turns **119** rules on
today; under unicorn 80 it turns on **104** `recommended` rules, and unicorn 80 adds a
second preset — `configs.unopinionated` — that turns on a further **234**. So the
recommended set gets _smaller_ (119 → 104) while 85 rules start firing that did not
before and 85 stop firing.

`eslint.config.mjs` turns unicorn's recommended set on wholesale
(`...eslintPluginUnicorn.configs.recommended.rules`), so the whole set arrives enabled.
The repo's own 12 opt-outs and 12 opt-ins then apply on top, and `eslint-config-prettier`
(spread last) silences 4 more (`template-indent`, `empty-brace-spaces`,
`no-nested-ternary`, `number-literal-case`). Net effect on this repo: **105 unicorn
rules fire today, 105 would fire after the upgrade** — the count barely moves, but
almost every rule in it is a different one. That is the real cost of this upgrade: not
a bigger lint, a _rewritten_ one. (The 105 was read out of `npx eslint --print-config`
and reproduced independently from both rule sets, so it is measured, not estimated.)

The 85 rules that start firing:

```
class-reference-in-static-methods, consistent-boolean-name, consistent-class-member-order,
consistent-conditional-object-spread, consistent-json-file-read,
consistent-template-literal-escape, consistent-tuple-labels, default-export-style,
isolated-functions, logical-assignment-operators, max-nested-calls, name-replacements,
no-array-concat-in-loop, no-array-splice, no-asterisk-prefix-in-documentation-comments,
no-break-in-nested-loop, no-computed-property-existence-check, no-confusing-array-splice,
no-confusing-array-with, no-duplicate-if-branches, no-duplicate-loops,
no-duplicate-set-values, no-immediate-mutation, no-incorrect-query-selector,
no-incorrect-template-string-interpolation, no-late-current-target-access,
no-late-event-control, no-leading-empty-lines, no-loop-iterable-mutation,
no-mismatched-map-key, no-non-function-verb-prefix, no-object-methods-with-collections,
no-optional-chaining-on-undeclared-variable, no-return-array-push, no-selector-as-dom-name,
no-this-outside-of-class, no-top-level-assignment-in-function, no-top-level-side-effects,
no-uncalled-method, no-undeclared-class-members, no-unnecessary-array-flat-map,
no-unnecessary-boolean-comparison, no-unnecessary-parameters, no-unnecessary-splice,
no-unreadable-for-of-expression, no-unsafe-json-serialization, no-unsafe-property-key,
no-unsafe-string-replacement, no-useless-else, no-useless-recursion, operator-assignment,
prefer-abort-signal-any, prefer-abort-signal-timeout, prefer-array-from-async,
prefer-array-iterable-methods, prefer-array-slice, prefer-combined-guards, prefer-continue,
prefer-dom-node-html-methods, prefer-else-if, prefer-get-or-insert-computed,
prefer-group-by, prefer-hoisting-branch-code, prefer-https,
prefer-includes-over-repeated-comparisons, prefer-iterator-to-array, prefer-iterator-zip,
prefer-location-assign, prefer-number-is-safe-integer, prefer-object-destructuring-defaults,
prefer-observer-apis, prefer-options-parameter, prefer-private-class-fields,
prefer-promise-try, prefer-regexp-exec, prefer-scoped-selector, prefer-set-methods,
prefer-simple-condition-first, prefer-single-object-destructuring, prefer-smaller-scope,
prefer-then-catch, prefer-type-literal-last, require-spread-parentheses,
single-line-block-comment-style, switch-case-break-position
```

**Three rule names in `eslint.config.mjs` change or vanish.** Verified against the
unicorn 80 tarball:

| Configured now                        | In unicorn 80                                                                                       |
| ------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `unicorn/prevent-abbreviations` (off) | **renamed** to `unicorn/name-replacements`; the old name survives as a deprecated alias             |
| `unicorn/better-regex` (**error**)    | **removed** — "Prefer `eslint-plugin-regexp`"; the old name survives only as a deprecated alias     |
| `unicorn/no-array-for-each` (off)     | **renamed** to `unicorn/no-for-each`; the old name is **not** in the deprecated list, so it is gone |

The other 21 unicorn rules the config names explicitly are all still present under the
same names. But the two renamed rules set to `off` need more than a rename, and the
third needs to be _dropped_ rather than renamed:

- **`prevent-abbreviations` → `name-replacements`.** The opt-out has to move with the
  rename. `name-replacements` is in unicorn 80's `recommended` set, so leaving
  `'unicorn/prevent-abbreviations': 'off'` in place switches the opt-out off and the
  replacement rule **on** — `name-replacements` would start firing across the codebase.
  The `off` entry has to be re-pointed at the new name.
- **`better-regex` → dropped.** Under unicorn 80 the old name resolves to a deprecated
  alias whose `create()` returns `{}` — it reports nothing but still counts as a
  configured rule. It has no replacement in unicorn (the message is "Prefer
  `eslint-plugin-regexp`"), so the honest options are to add `eslint-plugin-regexp` and
  point at it, or to drop the rule. Keeping `'unicorn/better-regex': 'error'` means
  keeping a rule that never fires — a silent loss of the check it was doing.
- **`no-array-for-each` → `no-for-each`.** Only the name changes; the opt-out stays.
  `no-for-each` is `unopinionated` in unicorn 80, so it is not in the `recommended`
  preset and would not fire even without the opt-out.

Two ESLint behaviours, both confirmed by running ESLint 9.39.5 directly:

- A rule name the plugin does not define, set to **`off`**, is tolerated — ESLint does
  not validate it. So the renamed rules set to `off` will not break the config.
  ESLint 10's source has the same gate (`lib/config/config.js`: `if (ruleOptions[0] === 0) { continue; }`
  before the rule is looked up).
- The same rule name set to a **severity** is a hard config error:
  `TypeError: Key "rules": Key "unicorn/no-for-each": Could not find "no-for-each" in plugin "unicorn".`
  So a rule that disappears entirely must not be left at a severity.
- A deprecated rule used at a severity above `off` is **not** reported by the default
  formatter and does **not** fail `--max-warnings 0`. ESLint records it in
  `results[].usedDeprecatedRules`, which only the `--format json` output carries
  (verified: `unicorn/better-regex` at `error` under a unicorn-80-shaped alias rule
  exits 0 and prints nothing). CI runs `npx eslint . --max-warnings 0`, so the
  deprecation will not be noticed there — it has to be found by reading the config.

**How to verify:** `npm install --save-dev eslint@10 @eslint/js@10 eslint-plugin-unicorn@80 eslint-plugin-perfectionist@5 typescript-eslint@8` then `npx eslint . --max-warnings 0`. Expect to (a) re-point the `prevent-abbreviations` opt-out at `name-replacements`, (b) drop or replace `unicorn/better-regex` with
`eslint-plugin-regexp`, and (c) triage whatever the newly-enabled recommended rules
report. `typescript-eslint` 8.73.0 already declares `eslint: "^8.57.0 || ^9.0.0 || ^10.0.0"`,
so it accepts ESLint 10 unchanged.

### `eslint-plugin-perfectionist` 4.15.1 → 5.14.0

Not Node-gated (`^20.0.0 || >=22.0.0`) and its peer accepts ESLint 8, 9 and 10. All
four rules the config uses are still present under the same names (`sort-imports`,
`sort-named-imports`, `sort-named-exports`, `sort-exports`); the rule count goes from
20 to 24. This is the low-risk half of the ESLint upgrade — it can be taken on its own
before or with the ESLint 10 move.

### `typescript` 5.9.3 → 7.0.2

Blocked by `typescript-eslint` (see blocker 2). Nothing to do until typescript-eslint 9
ships. When it does: `npm install --save-dev typescript@7` then `npx tsc --noEmit`,
expecting peer-dep breakage with the current 8.73.0 and likely new type errors.

### `better-sqlite3` 12.11.1 → 13.2.0

Blocked on Node ≥ 22. `src/services/history.ts:17` imports it (`import Database from
'better-sqlite3'`). Neither v12 nor v13 bundles types (`"types": "none"` in both), so
`@types/better-sqlite3` is still required — and v13 goes with `@types/better-sqlite3`
9.6.0 (currently 7.6.13, which tracks v12).

**How to verify:** `npm install better-sqlite3@13 @types/better-sqlite3@9` then
`npm test`. The important check is that better-sqlite3 13 opens the **existing**
`locopilot.db` and reads its rows — a storage-format change would orphan the
conversation history, and this database holds 478 sessions. `tests/subagent-log-migration.test.mjs`
and `tests/session-model-selection.test.mjs` both open the database directly, so they
cover part of it.

### `chalk` 5.6.2 → 6.0.1

Blocked on Node ≥ 22. One import: `src/app/lib/logger.ts:7` (`import chalk from 'chalk'`).
The default export survives (`export default chalk` against `declare const chalk: ChalkInstance`),
and `chalk.level` and `chalk.supportsColor` are still there. The export map changes
shape (v5 exposes `"./source/index.js"`, v6 uses `{"types": ..., "default": ...}`), but
the root import is unaffected.

**How to verify:** `npm install chalk@6` then `npm test`, and check the logger still
emits colour.

### `jsdom` 28.1.0 → 29.1.1 (+ `@types/jsdom` 27 → 28)

**`npm outdated` understates this one.** It reports jsdom's latest as **29.1.1**, but the
registry's `latest` dist-tag is **31.0.1**. The reason is that `npm outdated` picks the
"latest" with `npm-pick-manifest`, which **filters candidates by `engines.node` against
the running Node** — so a version that needs a newer Node than the local one is silently
skipped and the next best one is reported instead. Verified by running
`npm-pick-manifest`'s own filter logic against each candidate's `engines`:

| jsdom             | `engines.node`                         | installs on Node 20.20.2 (CI) | installs on Node 24.11.0 (this machine) |
| ----------------- | -------------------------------------- | ----------------------------- | --------------------------------------- |
| 28.1.0 (current)  | `^20.19.0 \|\| ^22.13.0 \|\| >=24.0.0` | yes                           | yes                                     |
| 29.1.1            | `^20.19.0 \|\| ^22.13.0 \|\| >=24.0.0` | yes                           | yes                                     |
| 30.1.3            | `^22.22.2 \|\| ^24.15.0 \|\| >=26.0.0` | **no**                        | **no**                                  |
| 31.0.1 (`latest`) | `^22.22.2 \|\| ^24.15.0 \|\| >=26.0.0` | **no**                        | **no**                                  |

So jsdom 30/31 need Node **22.22.2+ or 24.15.0+** — note this machine runs Node
**24.11.0**, which is _below_ 24.15.0, so jsdom 30/31 do not install locally either until
Node is upgraded. jsdom 30.1.3 was published 2026-10-15 and 31.0.1 on 2026-11-13, so
this moved recently and `npm outdated` has not caught up.

`src/tools/web/htmlExtractor.ts:17` imports `{ JSDOM, VirtualConsole }`;
`scripts/mermaid/test-mermaid-client.mjs` and `tests/markdown-pipeline.test.mjs` also
import it. The API surface is unchanged across 29, 30 and 31: all three are still
CommonJS (`"main": "./lib/api.js"`, `"type": "commonjs"`) and still export both names
(`exports.JSDOM = JSDOM; exports.VirtualConsole = VirtualConsole;` — `lib/api.js:367-369`
in v29, `:309-311` in v31). None of them ships type declarations, so `@types/jsdom` is
required.

**The types package needs matching.** `@types/jsdom` publishes majors **27, 28 and 30**
— there is no 29.x. The pairing to use is therefore:

| jsdom            | `@types/jsdom`   | note                                                                   |
| ---------------- | ---------------- | ---------------------------------------------------------------------- |
| 28.1.0 (current) | 27.0.0 (current) | already one major behind                                               |
| 29.1.1           | **28.0.3**       | the closest published types                                            |
| 30.x / 31.x      | **30.0.0**       | published 2026-08-07, before jsdom 30 shipped — check it against 30/31 |

`@types/jsdom` 28.0.3 (published 2026-05-12) is the right companion for jsdom 29.
`@types/jsdom` 30.0.0 predates jsdom 30.0.0, so treat it as untested against jsdom 30+
and expect small type mismatches.

**How to verify:** `npm install jsdom@29 @types/jsdom@28.0.3` then `npm test` — the HTML
extraction path is covered by the web-search suites. Then, separately, `npm install
jsdom@31 @types/jsdom@30` after Node is upgraded, and re-run.

### `marked` 15.0.12 → 18.2.1

Installable on Node 20 (`>= 20`). `src/components/MarkdownMessage/MarkdownMessage.tsx:3`
imports `{ marked }` and calls `marked.parse(trimmed, { breaks: true, gfm: true })`.
Checked against the 18.2.1 tarball: `marked(src, options)` keeps the same signature,
the `breaks`, `gfm` and `async` options are all still declared, and the root export is
unchanged. The only export that disappeared is `./marked.min.js`.

Note `marked-terminal`, which `CLAUDE.md` mentions for CLI rendering, is **not** a
dependency of this repository and is not imported anywhere — so the `marked` major is a
smaller change than it looks.

**How to verify:** `npm install marked@18` then `npm test` (the markdown pipeline is
covered by `tests/markdown-pipeline.test.mjs` and `tests/image-fit.test.mjs`), and
compare the rendered HTML of a message before and after. The output is sanitized by
DOMPurify and injected with `dangerouslySetInnerHTML`, so a rendering difference is a
security-relevant difference, not just a cosmetic one.

### `image-type` 4.1.0 → 6.1.0

Installable on Node 20 (`>= 20`). `src/tools/impl/fetchImageTool.ts:2` imports
`imageType` and calls `await imageType(buf)` at line 40, then checks
`type && type.mime.startsWith('image/')`.

The call contract changes but the call site survives it:

|               | v4                                                                     | v6                                                                                                    |
| ------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Signature     | `(input: Buffer \| Uint8Array): ImageTypeResult \| null` (synchronous) | `default function imageType(input: ArrayBuffer \| Uint8Array): Promise<ImageTypeResult \| undefined>` |
| Module format | CommonJS (`export =`)                                                  | **ESM-only** (`"type": "module"`)                                                                     |
| Formats       | no `avif`                                                              | adds `avif`                                                                                           |

The `await` on a non-promise value was already harmless in v4 and is required in v6;
the truthiness check tolerates both `null` and `undefined`. The repository is already
ESM (`"type": "module"`), so the ESM-only switch is not a problem.

**How to verify:** `npm install image-type@6` then exercise `fetch_image` against a PNG
and against a non-image — the tool must still refuse the non-image, which is the whole
point of the check.

### `eventsource-parser` 3.1.1 → 4.1.3

Blocked on Node ≥ 22.12. Two imports, both from the `/stream` subpath:
`src/app/hooks/slashCommands/compact.ts:1` and `src/app/lib/chatTurn.ts:1`, both using
`EventSourceParserStream` and the `EventSourceMessage` type. v4 keeps the `./stream`
subpath and still exports both names
(`export declare class EventSourceParserStream extends TransformStream<string, EventSourceMessage>`
and `export type { EventSourceMessage } from './types.ts'` in `dist/stream.d.ts`).
The exports map loses its `require` condition, so v4 is ESM-only — fine here.

**How to verify:** `npm install eventsource-parser@4` then `npm test`; the SSE client
is covered by `tests/sse-routing.test.mjs`.

### `lint-staged` 15.5.2 → 17.6.1

Blocked on Node ≥ 22.22.1. Dev-only (it drives the `husky` pre-commit hook). Low
code risk, but it decides whether `prettier --write` runs on every staged file — so
take it together with, not before, the Prettier decision.

### `@types/node` 25.9.9 → 26.6.6, `@types/better-sqlite3` 7.6.13 → 9.6.0, `@types/jsdom` 27 → 28

Types only. `@types/node` 26 tracks Node 26, which is not the LTS this project should
target — take it only alongside a Node version bump. `@types/better-sqlite3` 7.x tracks
better-sqlite3 12, and there is no 8.x, so 9.6.0 goes with better-sqlite3 13 (see
above). `@types/jsdom` 27 tracks jsdom 28; 28.0.3 is the right companion for jsdom 29,
and 30.0.0 for jsdom 30+ (see the jsdom section for the full pairing table).

## Recommended order

1. **Prettier style commit** (steps 1 and 2 above: `.prettierignore` for the golden
   fixtures + reformat the 10 drifting files). Independent of everything else, it makes
   the CI prettier step green, and it unblocks CI to run `tsc`, `npm test` and
   `npm run build` at all — which every later step wants.
2. **Bump CI to Node 24.** One line in `.github/workflows/ci.yml`. Unblocks seven
   majors and makes CI test the runtime this machine actually runs. Take Node
   **24.15.0 or newer** if jsdom 30+ is also wanted — 24.15.0 is the floor jsdom 30
   and 31 ask for, and the Node 24 line is already past it (`v24.22.3`).
3. **The low-risk majors** (no Node change needed): `eslint-plugin-perfectionist` 5,
   `image-type` 6, `marked` 18, and `jsdom` 29 + `@types/jsdom` 28.0.3. Each verified
   by the recipe above.
4. **The ESLint stack**: `eslint` 10 + `@eslint/js` 10 + `eslint-plugin-unicorn` 80,
   with the `prevent-abbreviations` opt-out re-pointed at `name-replacements`,
   `no-array-for-each` renamed to `no-for-each`, and `better-regex` replaced or
   dropped. Expect the largest diff of any of this: unicorn's rule set grows from 127
   rules to 379, the `recommended` preset is _rewritten_ (119 rules on today, 104 on
   after, plus a new 234-rule `unopinionated` preset), and 85 rules start firing on
   this repo while 85 stop.
5. **The Node-gated majors**: `openai` 7 (the one worth the most attention, because
   the adapter depends on three specific surfaces), `better-sqlite3` 13,
   `eventsource-parser` 4, `chalk` 6, `lint-staged` 17, and — once Node is at
   24.15+/22.22.2+ — `jsdom` 31 + `@types/jsdom` 30.
6. **TypeScript 7**, when typescript-eslint 9 exists. Not actionable now.

Each of these is a separate commit with its own verification, per the repository's
convention that a dependency bump is reviewed on its own.

## How to reproduce the findings

```bash
npm outdated                       # the remaining majors — but see the caveat below
npm view <pkg> version             # the TRUE latest, unfiltered by engines
npm view <pkg> engines peerDependencies --json
npm view typescript-eslint versions --json
curl -s https://nodejs.org/dist/index.json | head -c 400   # the release list
curl -s https://raw.githubusercontent.com/nodejs/Release/main/schedule.json
```

**Caveat on `npm outdated`.** Its "Latest" column is _not_ the registry's `latest`
dist-tag: `npm outdated` resolves it with `npm-pick-manifest`, which skips any
candidate whose `engines.node` the running Node does not satisfy. jsdom is the live
example — `npm outdated` says 29.1.1 while `npm view jsdom version` says 31.0.1,
because jsdom 30+ needs Node 22.22.2+/24.15.0+ and the local Node is 24.11.0. Always
confirm with `npm view <pkg> version` before concluding a package has no newer major.

To check a package's rule set or API surface without installing it:

```bash
cd /tmp && npm pack eslint-plugin-unicorn@80.0.0 && tar -xzf eslint-plugin-unicorn-80.0.0.tgz
ls package/rules/                       # which rules exist
grep -rn "deprecated" package/create-plugin.js   # the rename/removal table
```

The unicorn 80 rename table is in `create-plugin.js` and reads, in part:
`'better-regex': { message: 'Removed. Prefer `eslint-plugin-regexp`', replacedBy: [] }`,
`'prevent-abbreviations': { message: 'Renamed to `unicorn/name-replacements`.', replacedBy: ['unicorn/name-replacements'] }`.
