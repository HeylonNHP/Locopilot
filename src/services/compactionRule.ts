/**
 * Which model and which provider the COMPACTION calls run on: the rule itself,
 * with no dependencies.
 *
 * The rule is resolved in order:
 *   1. The conversation's own selection, one value with three states
 *      (`CompactionSelection`), so a model is never pinned without its provider.
 *   2. Otherwise the global default: the global compaction model and provider.
 *   3. Otherwise the conversation's main model, on the main provider.
 *
 * The provider follows the model's source. `same-as-main` runs on the main
 * provider; an explicit selection runs on the provider it names; an inherited
 * global model runs on the global provider, or on the main one when none is set.
 *
 * The invariant: a model is never handed to a provider pinned for a different
 * model. That combination comes back as an unexplained 404.
 *
 * No runtime imports, so the browser can use the same rule. The server-side
 * composer (`src/services/compactionSelection.ts`) needs the LLM adapters, which
 * are far too heavy for a browser bundle. The only import here is a type.
 */

import type { CompactionSelection } from './sessionSelection';

/** Where the compaction MODEL came from. */
export type CompactionModelSource =
  /** The conversation pinned a compaction model. */
  | 'session'
  /** The conversation pinned "the conversation's own main model" (`same-as-main`). */
  | 'session-main'
  /** The global default compaction model. */
  | 'global'
  /** Nothing was pinned: the conversation's own main model. */
  | 'main';

/** Where the compaction PROVIDER came from. */
export type CompactionProviderSource =
  /** The conversation pinned a compaction provider. */
  | 'session'
  /** The global default compaction provider. */
  | 'global'
  /** The main chat provider. */
  | 'main';

export interface CompactionRuleInput {
  /** The conversation's main model — the fallback when nothing is pinned. */
  mainModel: string;
  /**
   * The conversation's own compaction selection.
   *
   * ONE value with THREE states — see `CompactionSelection` in
   * `src/services/sessionSelection.ts`:
   * - `inherit-default` — use the global default pair;
   * - `same-as-main` — the conversation's own main model, on the main
   *   provider;
   * - `explicit` — a named model on a named provider.
   *
   * Absent or `null` means `inherit-default`.
   */
  sessionCompaction?: CompactionSelection | null | undefined;
  /**
   * The global default compaction model. `''` means "the conversation's own
   * main model", which is the same thing as no global default at all.
   *
   * The GLOBAL pair keeps its two-field shape: `config.json` is hand-edited,
   * and "a global model with no provider of its own" has a meaning — the
   * model, on the provider the chat runs on. Only the CONVERSATION's own
   * selection became one value, because that is the one the client writes.
   */
  globalCompactionModel?: string | null | undefined;
  /**
   * The global default compaction provider — the provider that serves
   * {@link globalCompactionModel}. `null` / `undefined` means "the main chat
   * provider".
   */
  globalCompactionProviderId?: string | null | undefined;
}

export interface CompactionRuleResult {
  /** The model the compaction calls run on. */
  model: string;
  /**
   * The provider that serves it, or `null` when the MAIN provider is used.
   *
   * `null` is a real answer ("the same provider the chat runs on"), not
   * "unknown": the caller resolves the main provider itself.
   */
  providerId: string | null;
  /** Where {@link model} came from. */
  modelSource: CompactionModelSource;
  /** Where {@link providerId} came from. */
  providerSource: CompactionProviderSource;
}

function trimmedOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Resolve the compaction selection from the pins alone.
 *
 * See the module comment for the rule. This function is pure: it reads the
 * pins and answers. It never probes a provider, never consults a provider
 * list and never falls back on its own — whether a pinned provider id names
 * a configured provider is a question only the server can answer, and it
 * lives in `src/services/compactionSelection.ts`.
 */
export function resolveCompactionRule(input: CompactionRuleInput): CompactionRuleResult {
  const {
    mainModel,
    sessionCompaction,
    globalCompactionModel: globalModelRaw,
    globalCompactionProviderId: globalProviderIdRaw,
  } = input;
  const session = sessionCompaction ?? { kind: 'inherit-default' };
  const globalModel = trimmedOrEmpty(globalModelRaw);
  const globalProviderId = trimmedOrEmpty(globalProviderIdRaw);

  // -- the model -----------------------------------------------------
  let model: string;
  let modelSource: CompactionModelSource;
  if (session.kind === 'same-as-main') {
    // "The conversation's own main model". Deliberately NOT the global
    // default: an explicit "same as main" outranks the global default.
    model = mainModel;
    modelSource = 'session-main';
  } else if (session.kind === 'explicit') {
    model = session.model;
    modelSource = 'session';
  } else if (globalModel === '') {
    model = mainModel;
    modelSource = 'main';
  } else {
    model = globalModel;
    modelSource = 'global';
  }

  // -- the provider --------------------------------------------------
  //
  // The provider is chosen so that a model is never handed to an endpoint
  // that was pinned for a different one. The conversation's own selection
  // wins outright: it is a deliberate per-conversation choice, and it names
  // the model AND the provider that serves it.
  let providerId: string | null = null;
  let providerSource: CompactionProviderSource = 'main';
  if (session.kind === 'same-as-main') {
    // "Same as the conversation's own main model" means the same MODEL *and*
    // the same PROVIDER. The selection carries no provider of its own.
    providerId = null;
    providerSource = 'main';
  } else if (session.kind === 'explicit') {
    providerId = session.providerId;
    providerSource = 'session';
  } else if (modelSource === 'global' && globalProviderId !== '') {
    // The global pair travels together: the global model runs on the global
    // provider, and on the main provider when no global provider is set.
    providerId = globalProviderId;
    providerSource = 'global';
  }

  return { model, providerId, modelSource, providerSource };
}
