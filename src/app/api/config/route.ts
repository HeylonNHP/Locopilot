// GET /api/config - read current config
// PUT /api/config - update config
import { type NextRequest, NextResponse } from 'next/server';

import { MAX_CONFIG_TIMEOUT_MS } from '@/constants';
import { invalidateCapCache } from '@/services/capResolver';
import {
  DEFAULT_ADAPTER_RETRY,
  DEFAULT_RETRYABLE_STATUSES,
  DEFAULT_WEB_SEARCH_SETTINGS,
  MAX_RETRY_BASE_DELAY_MS,
  MAX_RETRY_MAX_DELAY_MS,
  resolveWebSearchRequestTimeoutMs,
  RETRY_MAX_ATTEMPTS_LIMIT,
  RETRY_MAX_ATTEMPTS_MIN,
  type WebSearchSettingsShape,
} from '@/services/configDefaults';
import { buildFreshConfig, readConfig, saveConfig } from '@/services/configManager';
import {
  DEFAULT_DICTATION_CONFIG,
  DICTATION_PROVIDER_IDS,
  isDictationProviderId,
  isDictationUnloadMinutes,
  MAX_DICTATION_UNLOAD_MINUTES,
  MAX_DICTATION_VOCABULARY_CHARS,
} from '@/services/dictation/defaults';
import { purgeExpiredLogs } from '@/services/logFiles';
import { isLogRetentionDays, MAX_LOG_RETENTION_DAYS } from '@/services/logRetention';
import { invalidateModelIndex } from '@/services/modelIndex';
import { getNormalizedProviders, resolveProvider } from '@/services/providerResolver';
import { isFiniteInteger, isPlainObject, validateProvider } from '@/services/providerValidation';
import { invalidateSamplingParamCache } from '@/services/samplingParamsCache';
import { engineListProblem } from '@/services/searchEngineCatalog';
import { clearSpecialTokenSettingCache } from '@/services/specialTokenSetting';
import { invalidateToolMediaCache } from '@/services/toolMediaCache';
import { invalidateVisionCache } from '@/services/visionCache';
import {
  type CompletionMode,
  type Config,
  isCompactionReasoningEffort,
  isReasoningEffort,
  type ProviderConfig,
  REASONING_EFFORTS,
  SAME_AS_MAIN_REASONING,
} from '@/types/chatConfig';

const KNOWN_TOP_KEYS: Set<string> = new Set([
  'model',
  // Legacy alias accepted for backward compatibility with older
  // `config.json` files written before the `lastModel` → `model` rename.
  // New writes go out as `model`; `lastModel` is still accepted on input.
  'lastModel',
  'compactionModel',
  'compactionProviderId',
  'numCtx',
  'chatTimeoutMs',
  'yolo',
  // The removed Thinking checkbox. Accepted and ignored, so a tab opened
  // before the change can still save.
  'thinkingEnabled',
  'reasoningEffort',
  'compactionReasoningEffort',
  'promptTimestamps',
  'citeSources',
  'redactSecrets',
  'stripSpecialTokens',
  'logRetentionDays',
  'webSearch',
  'skills',
  'tools',
  'providers',
  'activeProviderId',
  'mcpToolSearch',
  'completionMode',
  'maxPromptLoopIterations',
  'retry',
  'dictation',
]);

const KNOWN_WEB_SEARCH_KEYS: Set<string> = new Set([
  'maxQueries',
  'resultsPerQuery',
  'perPageCharLimit',
  'engineOrder',
  'disabledEngines',
  'requestTimeoutMs',
]);

const KNOWN_SKILLS_KEYS: Set<string> = new Set(['enabled', 'disabled']);

const KNOWN_TOOLS_KEYS: Set<string> = new Set(['disabledMain', 'disabledSubAgent']);

const KNOWN_RETRY_KEYS: Set<string> = new Set([
  'enabled',
  'maxAttempts',
  'baseDelayMs',
  'maxDelayMs',
  'retryableStatuses',
]);

const KNOWN_DICTATION_KEYS: Set<string> = new Set([
  'provider',
  'language',
  'enabled',
  'vocabulary',
  'unloadMinutes',
]);

const DEFAULT_RETRY_CONFIG: NonNullable<Config['retry']> = DEFAULT_ADAPTER_RETRY;

/**
 * A validated PUT body: only the keys the request sent. A `webSearch` block may
 * omit keys; the save merges them from the stored config.
 */
type ValidatedConfig = Omit<Partial<Config>, 'webSearch'> & {
  webSearch?: Partial<WebSearchSettingsShape>;
};

function validateConfig(
  input: unknown
): { ok: true; config: ValidatedConfig } | { ok: false; error: string } {
  if (!isPlainObject(input)) {
    return { ok: false, error: 'Invalid config: body must be a JSON object' };
  }

  const unknownKeys = Object.keys(input).filter((k) => !KNOWN_TOP_KEYS.has(k));
  if (unknownKeys.length > 0) {
    return { ok: false, error: `Unknown config keys: ${unknownKeys.join(', ')}` };
  }

  const out: ValidatedConfig = {};

  if ('providers' in input) {
    if (!Array.isArray(input.providers)) {
      return { ok: false, error: "Invalid config: 'providers' must be an array" };
    }
    const providers: ProviderConfig[] = [];
    for (const [index, item] of input.providers.entries()) {
      const validated = validateProvider(item, `providers[${index}]`);
      if (typeof validated === 'string') {
        return { ok: false, error: `Invalid config: ${validated}` };
      }
      providers.push(validated);
    }
    out.providers = providers;
  }

  if ('activeProviderId' in input) {
    if (input.activeProviderId !== null && typeof input.activeProviderId !== 'string') {
      return { ok: false, error: "Invalid config: 'activeProviderId' must be a string or null" };
    }
    if (typeof input.activeProviderId === 'string' && input.activeProviderId.trim().length > 0) {
      out.activeProviderId = input.activeProviderId.trim();
    }
  }

  if ('model' in input || 'lastModel' in input) {
    // `model` is the canonical key; `lastModel` is a legacy alias kept for
    // backward compatibility with older `config.json` files. If both are
    // present, `model` wins.
    const v = input.model ?? input.lastModel;
    if (typeof v !== 'string') {
      return { ok: false, error: "Invalid config: 'model' must be a string" };
    }
    out.model = v;
  }

  if ('compactionModel' in input) {
    if (typeof input.compactionModel !== 'string') {
      return { ok: false, error: "Invalid config: 'compactionModel' must be a string" };
    }
    out.compactionModel = input.compactionModel;
  }

  if ('compactionProviderId' in input) {
    // `null` and `''` both mean "no global compaction provider" — the
    // compaction then runs on the main chat provider. Unlike
    // `activeProviderId` (which cannot be cleared), this field must be
    // clearable: a stale id would otherwise keep pointing at a provider
    // the user deleted.
    const v = input.compactionProviderId;
    if (v !== null && typeof v !== 'string') {
      return {
        ok: false,
        error: "Invalid config: 'compactionProviderId' must be a string or null",
      };
    }
    out.compactionProviderId = typeof v === 'string' ? v.trim() || null : null;
  }

  if ('numCtx' in input) {
    // No upper bound enforced server-side: Ollama caps the effective context
    // to the active model's `num_ctx` at runtime, and the UI surfaces that
    // as "capped by model limit". Arbitrary ceilings here only block valid
    // configurations for models with large context windows.
    if (!isFiniteInteger(input.numCtx) || input.numCtx <= 0) {
      return {
        ok: false,
        error: "Invalid config: 'numCtx' must be a positive integer",
      };
    }
    out.numCtx = input.numCtx;
  }

  if ('chatTimeoutMs' in input) {
    if (
      !isFiniteInteger(input.chatTimeoutMs) ||
      input.chatTimeoutMs <= 0 ||
      input.chatTimeoutMs > MAX_CONFIG_TIMEOUT_MS
    ) {
      return {
        ok: false,
        error: `Invalid config: 'chatTimeoutMs' must be a positive integer up to ${MAX_CONFIG_TIMEOUT_MS}`,
      };
    }
    out.chatTimeoutMs = input.chatTimeoutMs;
  }

  if ('yolo' in input) {
    if (typeof input.yolo !== 'boolean') {
      return { ok: false, error: "Invalid config: 'yolo' must be a boolean" };
    }
    out.yolo = input.yolo;
  }

  if ('reasoningEffort' in input) {
    const v = input.reasoningEffort;
    if (!isReasoningEffort(v)) {
      return {
        ok: false,
        error: `Invalid config: 'reasoningEffort' must be one of: ${REASONING_EFFORTS.join(', ')}`,
      };
    }
    out.reasoningEffort = v;
  }

  if ('compactionReasoningEffort' in input) {
    const v = input.compactionReasoningEffort;
    if (!isCompactionReasoningEffort(v)) {
      return {
        ok: false,
        error: `Invalid config: 'compactionReasoningEffort' must be one of: ${[...REASONING_EFFORTS, SAME_AS_MAIN_REASONING].join(', ')}`,
      };
    }
    out.compactionReasoningEffort = v;
  }

  if ('promptTimestamps' in input) {
    if (typeof input.promptTimestamps !== 'boolean') {
      return { ok: false, error: "Invalid config: 'promptTimestamps' must be a boolean" };
    }
    out.promptTimestamps = input.promptTimestamps;
  }

  if ('citeSources' in input) {
    if (typeof input.citeSources !== 'boolean') {
      return { ok: false, error: "Invalid config: 'citeSources' must be a boolean" };
    }
    out.citeSources = input.citeSources;
  }
  if ('redactSecrets' in input) {
    if (typeof input.redactSecrets !== 'boolean') {
      return { ok: false, error: "Invalid config: 'redactSecrets' must be a boolean" };
    }
    out.redactSecrets = input.redactSecrets;
  }
  if ('stripSpecialTokens' in input) {
    if (typeof input.stripSpecialTokens !== 'boolean') {
      return { ok: false, error: "Invalid config: 'stripSpecialTokens' must be a boolean" };
    }
    out.stripSpecialTokens = input.stripSpecialTokens;
  }
  if ('logRetentionDays' in input) {
    if (!isLogRetentionDays(input.logRetentionDays)) {
      return {
        ok: false,
        error: `Invalid config: 'logRetentionDays' must be a whole number from 0 to ${MAX_LOG_RETENTION_DAYS}`,
      };
    }
    out.logRetentionDays = input.logRetentionDays;
  }

  if ('mcpToolSearch' in input) {
    if (typeof input.mcpToolSearch !== 'boolean') {
      return { ok: false, error: "Invalid config: 'mcpToolSearch' must be a boolean" };
    }
    out.mcpToolSearch = input.mcpToolSearch;
  }

  if ('completionMode' in input) {
    const v = input.completionMode;
    if (typeof v !== 'string' || (v !== 'normal' && v !== 'prompt-loop')) {
      return {
        ok: false,
        error: "Invalid config: 'completionMode' must be 'normal' or 'prompt-loop'",
      };
    }
    out.completionMode = v as CompletionMode;
  }

  if ('maxPromptLoopIterations' in input) {
    if (
      !isFiniteInteger(input.maxPromptLoopIterations) ||
      input.maxPromptLoopIterations < 0 ||
      input.maxPromptLoopIterations > 1000
    ) {
      return {
        ok: false,
        error:
          "Invalid config: 'maxPromptLoopIterations' must be a non-negative integer up to 1000",
      };
    }
    out.maxPromptLoopIterations = input.maxPromptLoopIterations;
  }

  if ('webSearch' in input) {
    if (!isPlainObject(input.webSearch)) {
      return { ok: false, error: "Invalid config: 'webSearch' must be an object" };
    }
    const wsUnknown = Object.keys(input.webSearch).filter((k) => !KNOWN_WEB_SEARCH_KEYS.has(k));
    if (wsUnknown.length > 0) {
      return {
        ok: false,
        error: `Unknown config keys (webSearch): ${wsUnknown.join(', ')}`,
      };
    }
    // Only the keys the request actually sends. Starting from the defaults here
    // would reset every omitted key on a partial PUT; the merge at save time
    // fills omitted keys from the stored config instead.
    const webSearch: Partial<WebSearchSettingsShape> = {};
    if ('maxQueries' in input.webSearch) {
      const v = input.webSearch.maxQueries;
      if (!isFiniteInteger(v) || v < 0 || v > 100) {
        return {
          ok: false,
          error: "Invalid config: 'webSearch.maxQueries' must be a non-negative integer up to 100",
        };
      }
      webSearch.maxQueries = v;
    }
    if ('resultsPerQuery' in input.webSearch) {
      const v = input.webSearch.resultsPerQuery;
      if (!isFiniteInteger(v) || v < 0 || v > 100) {
        return {
          ok: false,
          error:
            "Invalid config: 'webSearch.resultsPerQuery' must be a non-negative integer up to 100",
        };
      }
      webSearch.resultsPerQuery = v;
    }
    if ('perPageCharLimit' in input.webSearch) {
      const v = input.webSearch.perPageCharLimit;
      // No upper bound enforced server-side: downstream consumers (web fetch
      // + the chat model) will truncate at their own natural limits, and the
      // auto-compactor already manages the resulting token load.
      if (!isFiniteInteger(v) || v < 0) {
        return {
          ok: false,
          error: "Invalid config: 'webSearch.perPageCharLimit' must be a non-negative integer",
        };
      }
      webSearch.perPageCharLimit = v;
    }
    if ('engineOrder' in input.webSearch) {
      const v = input.webSearch.engineOrder;
      const problem = engineListProblem(v, 'webSearch.engineOrder');
      if (problem) {
        return { ok: false, error: `Invalid config: ${problem}` };
      }
      webSearch.engineOrder = [...(v as string[])];
    }
    if ('disabledEngines' in input.webSearch) {
      const v = input.webSearch.disabledEngines;
      const problem = engineListProblem(v, 'webSearch.disabledEngines');
      if (problem) {
        return { ok: false, error: `Invalid config: ${problem}` };
      }
      webSearch.disabledEngines = [...(v as string[])];
    }
    if ('requestTimeoutMs' in input.webSearch) {
      const v = input.webSearch.requestTimeoutMs;
      if (!isFiniteInteger(v) || v <= 0 || v > MAX_CONFIG_TIMEOUT_MS) {
        return {
          ok: false,
          error: `Invalid config: 'webSearch.requestTimeoutMs' must be a positive integer up to ${MAX_CONFIG_TIMEOUT_MS}`,
        };
      }
      webSearch.requestTimeoutMs = v;
    }
    out.webSearch = webSearch;
  }

  if ('skills' in input) {
    if (!isPlainObject(input.skills)) {
      return { ok: false, error: "Invalid config: 'skills' must be an object" };
    }
    const skillsUnknown = Object.keys(input.skills).filter((k) => !KNOWN_SKILLS_KEYS.has(k));
    if (skillsUnknown.length > 0) {
      return {
        ok: false,
        error: `Unknown config keys (skills): ${skillsUnknown.join(', ')}`,
      };
    }
    const skills: { enabled: string[]; disabled: string[] } = { enabled: [], disabled: [] };
    if ('enabled' in input.skills) {
      const v = input.skills.enabled;
      if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) {
        return {
          ok: false,
          error: "Invalid config: 'skills.enabled' must be an array of strings",
        };
      }
      skills.enabled = v as string[];
    }
    if ('disabled' in input.skills) {
      const v = input.skills.disabled;
      if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) {
        return {
          ok: false,
          error: "Invalid config: 'skills.disabled' must be an array of strings",
        };
      }
      skills.disabled = v as string[];
    }
    out.skills = skills;
  }

  if ('tools' in input) {
    if (!isPlainObject(input.tools)) {
      return { ok: false, error: "Invalid config: 'tools' must be an object" };
    }
    const toolsUnknown = Object.keys(input.tools).filter((k) => !KNOWN_TOOLS_KEYS.has(k));
    if (toolsUnknown.length > 0) {
      return {
        ok: false,
        error: `Unknown config keys (tools): ${toolsUnknown.join(', ')}`,
      };
    }
    const tools: { disabledMain: string[]; disabledSubAgent: string[] } = {
      disabledMain: [],
      disabledSubAgent: [],
    };
    if ('disabledMain' in input.tools) {
      const v = input.tools.disabledMain;
      if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) {
        return {
          ok: false,
          error: "Invalid config: 'tools.disabledMain' must be an array of strings",
        };
      }
      tools.disabledMain = v as string[];
    }
    if ('disabledSubAgent' in input.tools) {
      const v = input.tools.disabledSubAgent;
      if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) {
        return {
          ok: false,
          error: "Invalid config: 'tools.disabledSubAgent' must be an array of strings",
        };
      }
      tools.disabledSubAgent = v as string[];
    }
    out.tools = tools;
  }

  if ('retry' in input) {
    if (!isPlainObject(input.retry)) {
      return { ok: false, error: "Invalid config: 'retry' must be an object" };
    }
    const retryUnknown = Object.keys(input.retry).filter((k) => !KNOWN_RETRY_KEYS.has(k));
    if (retryUnknown.length > 0) {
      return {
        ok: false,
        error: `Unknown config keys (retry): ${retryUnknown.join(', ')}`,
      };
    }
    const retry: NonNullable<Config['retry']> = { ...DEFAULT_RETRY_CONFIG };
    if ('enabled' in input.retry) {
      if (typeof input.retry.enabled !== 'boolean') {
        return { ok: false, error: "Invalid config: 'retry.enabled' must be a boolean" };
      }
      retry.enabled = input.retry.enabled;
    }
    if ('maxAttempts' in input.retry) {
      const v = input.retry.maxAttempts;
      if (!isFiniteInteger(v) || v < RETRY_MAX_ATTEMPTS_MIN || v > RETRY_MAX_ATTEMPTS_LIMIT) {
        return {
          ok: false,
          error: `Invalid config: 'retry.maxAttempts' must be an integer between ${RETRY_MAX_ATTEMPTS_MIN} and ${RETRY_MAX_ATTEMPTS_LIMIT}`,
        };
      }
      retry.maxAttempts = v;
    }
    if ('baseDelayMs' in input.retry) {
      const v = input.retry.baseDelayMs;
      if (!isFiniteInteger(v) || v < 0 || v > MAX_RETRY_BASE_DELAY_MS) {
        return {
          ok: false,
          error: `Invalid config: 'retry.baseDelayMs' must be a non-negative integer up to ${MAX_RETRY_BASE_DELAY_MS}`,
        };
      }
      retry.baseDelayMs = v;
    }
    if ('maxDelayMs' in input.retry) {
      const v = input.retry.maxDelayMs;
      if (!isFiniteInteger(v) || v < 0 || v > MAX_RETRY_MAX_DELAY_MS) {
        return {
          ok: false,
          error: `Invalid config: 'retry.maxDelayMs' must be a non-negative integer up to ${MAX_RETRY_MAX_DELAY_MS}`,
        };
      }
      retry.maxDelayMs = v;
    }
    if ('retryableStatuses' in input.retry) {
      const v = input.retry.retryableStatuses;
      if (
        !Array.isArray(v) ||
        !v.every((s) => isFiniteInteger(s) && s >= 100 && s < 600) ||
        v.length === 0
      ) {
        return {
          ok: false,
          error: `Invalid config: 'retry.retryableStatuses' must be a non-empty array of HTTP status codes (100-599). Defaults: ${DEFAULT_RETRYABLE_STATUSES.join(', ')}`,
        };
      }
      retry.retryableStatuses = v;
    }
    out.retry = retry;
  }

  if ('dictation' in input) {
    if (!isPlainObject(input.dictation)) {
      return { ok: false, error: "Invalid config: 'dictation' must be an object" };
    }
    const dictationUnknown = Object.keys(input.dictation).filter(
      (k) => !KNOWN_DICTATION_KEYS.has(k)
    );
    if (dictationUnknown.length > 0) {
      return {
        ok: false,
        error: `Unknown config keys (dictation): ${dictationUnknown.join(', ')}`,
      };
    }
    // Only the keys sent: the save merges them over the stored block.
    const dictation: NonNullable<Config['dictation']> = {};
    if ('provider' in input.dictation) {
      if (!isDictationProviderId(input.dictation.provider)) {
        return {
          ok: false,
          error: `Invalid config: 'dictation.provider' must be one of ${DICTATION_PROVIDER_IDS.join(', ')}`,
        };
      }
      dictation.provider = input.dictation.provider;
    }
    if ('enabled' in input.dictation) {
      if (typeof input.dictation.enabled !== 'boolean') {
        return { ok: false, error: "Invalid config: 'dictation.enabled' must be a boolean" };
      }
      dictation.enabled = input.dictation.enabled;
    }
    if ('language' in input.dictation) {
      if (typeof input.dictation.language !== 'string' || !input.dictation.language.trim()) {
        return {
          ok: false,
          error: "Invalid config: 'dictation.language' must be a non-empty string",
        };
      }
      dictation.language = input.dictation.language.trim();
    }
    if ('vocabulary' in input.dictation) {
      const { vocabulary } = input.dictation;
      if (typeof vocabulary !== 'string' || vocabulary.length > MAX_DICTATION_VOCABULARY_CHARS) {
        return {
          ok: false,
          error: `Invalid config: 'dictation.vocabulary' must be a string of at most ${MAX_DICTATION_VOCABULARY_CHARS} characters`,
        };
      }
      dictation.vocabulary = vocabulary.trim();
    }
    if ('unloadMinutes' in input.dictation) {
      if (!isDictationUnloadMinutes(input.dictation.unloadMinutes)) {
        return {
          ok: false,
          error: `Invalid config: 'dictation.unloadMinutes' must be a whole number from 0 to ${MAX_DICTATION_UNLOAD_MINUTES}`,
        };
      }
      dictation.unloadMinutes = input.dictation.unloadMinutes;
    }
    out.dictation = dictation;
  }

  return { ok: true, config: out };
}

export async function GET(): Promise<NextResponse> {
  try {
    // A missing file is created with defaults by `readConfig`. A file that
    // exists but cannot be read is an error the page must show, not an empty
    // config to build on (saving over it would destroy the owner's settings).
    const result = await readConfig();
    if (!result.ok) {
      return NextResponse.json({ error: result.message }, { status: 503 });
    }
    // No provider is probed here: the context window comes from
    // `GET /api/numctx`, so reading the config never waits on a provider that
    // is slow or down.
    return NextResponse.json({ config: result.config });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json({ error: `Failed to load config: ${message}` }, { status: 500 });
  }
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  try {
    const rawBody: unknown = await request.json();
    const validation = validateConfig(rawBody);
    if (!validation.ok) {
      return NextResponse.json({ error: validation.error }, { status: 400 });
    }
    const body = validation.config;
    const current = await readConfig();
    if (!current.ok) {
      // Refused, not replaced: a file that cannot be read may hold the owner's
      // providers and keys, and this save would overwrite them with defaults.
      return NextResponse.json({ error: current.message }, { status: 503 });
    }
    const currentConfig: Config = current.config;
    // Defaults fill only the fields the file does not have. The window is NOT
    // among them: it is written once, when the file is created (Phase 3.1), so
    // a save of an existing file never invents a window the owner did not set.
    // Providers are not defaulted either; an empty list is not a saved choice.
    const defaults = buildFreshConfig();
    delete defaults.numCtx;
    delete defaults.providers;
    const base: Config = {
      ...defaults,
      ...currentConfig,
    };

    // Merge webSearch if provided: defaults, then the stored block, then the
    // keys this request sent. The timeout is re-checked because a hand-edited
    // config.json value is never validated when it is read.
    const updatedWebSearch = {
      ...DEFAULT_WEB_SEARCH_SETTINGS,
      ...base.webSearch,
      ...body.webSearch,
    };
    updatedWebSearch.requestTimeoutMs = resolveWebSearchRequestTimeoutMs(
      updatedWebSearch.requestTimeoutMs
    );

    // Merge retry if provided (shallow `...body` would replace the whole
    // object and drop defaulted fields, mirroring the webSearch pattern).
    const updatedRetry = body.retry
      ? { ...DEFAULT_RETRY_CONFIG, ...base.retry, ...body.retry }
      : { ...DEFAULT_RETRY_CONFIG, ...base.retry };

    const updatedDictation = body.dictation
      ? { ...DEFAULT_DICTATION_CONFIG, ...base.dictation, ...body.dictation }
      : { ...DEFAULT_DICTATION_CONFIG, ...base.dictation };

    const updatedConfig: Config = {
      ...base,
      ...body,
      webSearch: updatedWebSearch,
      retry: updatedRetry,
      dictation: updatedDictation,
    };

    // Scrub empty per-provider API keys.
    if (updatedConfig.providers) {
      for (const provider of updatedConfig.providers) {
        if (provider.apiKey !== undefined && provider.apiKey.trim() === '') {
          delete provider.apiKey;
        }
        if (provider.model !== undefined && provider.model.trim() === '') {
          delete provider.model;
        }
      }
    }

    // `lastModel` is a legacy alias kept only for backward-compatible reads
    // of older `config.json` files. If we have a `model` (the canonical key),
    // drop the legacy duplicate from the persisted output so the file
    // migrates cleanly to the new key on the next save.
    if (updatedConfig.model !== undefined) {
      delete updatedConfig.lastModel;
    }

    // Invalidate the cap-resolver and vision caches for any provider
    // whose identity (provider/baseUrl/model) changed. Without this, stale
    // entries from a previous model/runner state would persist for up to 5
    // minutes. A change of `numCtx` is deliberately NOT a trigger: a model's
    // maximum does not depend on the setting, and clearing the cache would
    // throw away a limit learned from a 400 just as the user raises the window.
    const currentProviders = getNormalizedProviders(currentConfig ?? null);
    const nextProviders = getNormalizedProviders(updatedConfig);
    const changedProviderIds = new Set<string>();
    for (const next of nextProviders) {
      const current = currentProviders.find((p) => p.id === next.id);
      if (
        !current ||
        current.provider !== next.provider ||
        current.baseUrl !== next.baseUrl ||
        current.model !== next.model
      ) {
        changedProviderIds.add(next.id);
      }
    }
    for (const current of currentProviders) {
      const next = nextProviders.find((p) => p.id === current.id);
      if (!next) {
        changedProviderIds.add(current.id);
      }
    }

    for (const id of changedProviderIds) {
      const current = currentProviders.find((p) => p.id === id);
      const next = nextProviders.find((p) => p.id === id);
      if (next?.baseUrl && next?.model) {
        invalidateCapCache(next.baseUrl, next.model);
        invalidateVisionCache(next.baseUrl, next.model, next.provider);
        invalidateSamplingParamCache(next.baseUrl, next.model, next.provider);
        invalidateToolMediaCache(next.baseUrl, next.model, next.provider);
      }
      if (current?.baseUrl && current?.model) {
        invalidateCapCache(current.baseUrl, current.model);
        invalidateVisionCache(current.baseUrl, current.model, current.provider);
        invalidateSamplingParamCache(current.baseUrl, current.model, current.provider);
        invalidateToolMediaCache(current.baseUrl, current.model, current.provider);
      }
      // The provider's live model list may have changed with its address or
      // its kind, so what the index knows about it is no longer trustworthy.
      invalidateModelIndex(id);
    }

    // Switching the active provider (without editing provider entries)
    // changes which credentials/model we talk to next, so invalidate the
    // old and new active-provider caches as well.
    const currentActive = resolveProvider(currentConfig ?? null, currentConfig?.activeProviderId);
    const nextActive = resolveProvider(updatedConfig, updatedConfig.activeProviderId);
    if (
      currentActive?.baseUrl &&
      currentActive?.model &&
      (currentActive.id !== nextActive?.id || currentActive.model !== nextActive?.model)
    ) {
      invalidateCapCache(currentActive.baseUrl, currentActive.model);
      invalidateVisionCache(currentActive.baseUrl, currentActive.model, currentActive.provider);
      invalidateSamplingParamCache(
        currentActive.baseUrl,
        currentActive.model,
        currentActive.provider
      );
      invalidateToolMediaCache(currentActive.baseUrl, currentActive.model, currentActive.provider);
    }
    if (nextActive?.baseUrl && nextActive?.model) {
      invalidateCapCache(nextActive.baseUrl, nextActive.model);
      invalidateVisionCache(nextActive.baseUrl, nextActive.model, nextActive.provider);
      invalidateSamplingParamCache(nextActive.baseUrl, nextActive.model, nextActive.provider);
      invalidateToolMediaCache(nextActive.baseUrl, nextActive.model, nextActive.provider);
    }

    await saveConfig(updatedConfig);
    // The setting is read synchronously with a short cache; a change applies
    // from the next model call, not a couple of seconds later.
    clearSpecialTokenSettingCache();
    // A shorter retention applies now, not at the next midnight.
    if (body.logRetentionDays !== undefined) purgeExpiredLogs();
    return NextResponse.json({ config: updatedConfig });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json({ error: `Failed to save config: ${message}` }, { status: 500 });
  }
}
