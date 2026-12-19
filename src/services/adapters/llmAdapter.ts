import type { ToolCallArguments } from '@/tools/tools';
import type { LlmProvider, ReasoningEffort } from '@/types/chatConfig';
import type { PruneMark } from '@/types/contextPruning';

/**
 * Per-request LLM context. Threaded through every LLM call so concurrent
 * requests do not clobber each other's provider, baseUrl, apiKey, or `think`
 * flag. Previously these were read from module-level singletons
 * (`activeAdapter` in `services/llm.ts`, the `client` axios instance in the
 * OpenAI-compatible adapter), which meant two simultaneous requests with
 * different providers (or one with `think: true` and one without) would
 * race on the singleton and pick up the wrong values.
 *
 * Adapters receive this object in `sendChat`/`sendChatStream`/`fetchModels`
 * and use it instead of any module state. The `apiKey` is consulted by both
 * the OpenAI-compatible adapter (always) and the Ollama adapter (only when
 * present — it is used as a Bearer token in the Authorization header).
 */
export interface LlmRequestContext {
  provider?: LlmProvider;
  baseUrl: string;
  apiKey?: string;
  /**
   * Per-request correlation ID stamped by the chat route so adapter-level
   * logs and dump files can be matched to the route's `logger.error` line
   * and the SSE `error` event. Optional — adapters that surface logs
   * (notably the OpenAI-compatible 400 dump) should include it whenever
   * the source request has one.
   */
  requestId?: string;
}

/**
 * Minimal shape of the axios-like HTTP client the LLM adapters use. The
 * real `AxiosInstance` from `axios` satisfies this structurally; declaring
 * the narrow type here keeps the adapter contract free of a hard axios
 * dependency in the interface.
 */
export interface AxiosLike {
  get<T = unknown>(url: string, config?: unknown): Promise<{ data: T }>;
  post<T = unknown>(url: string, data?: unknown, config?: unknown): Promise<{ data: T }>;
  isAxiosError?(error: unknown): boolean;
}

export interface ToolCall {
  id: string;
  function: {
    name: string;
    arguments: ToolCallArguments;
  };
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, unknown>;
      required?: string[];
      // F3: MCP tool schemas are handed to the model verbatim, so every
      // extra JSON-Schema keyword the server sent ($defs, definitions,
      // $ref, additionalProperties, $schema, title, …) must survive here.
      [schemaKeyword: string]: unknown;
    };
  };
}

export interface ChatMessage {
  /**
   * Optional stable database id. Populated when a message is loaded from
   * SQLite so callers can reference a specific persisted row (e.g. for
   * deletion). Not sent to the LLM and stripped during serialization.
   */
  id?: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  thinking?: string;
  tool_calls?: [ToolCall, ...ToolCall[]];
  /** OpenAI-compatible: identifies which tool call this result answers. */
  tool_call_id?: string;
  /** Base64-encoded images for multimodal/vision models. */
  images?: string[];
  /**
   * What the sub-agents of a `run_subagents` call printed while they ran, one
   * entry per agent. Present only on the `tool` message that answers that call.
   *
   * UI-only: the trace belongs to the tool call that produced it, so it is kept
   * and dropped together with that message (compaction included) and can never
   * drift to another position. It is NEVER sent to a model — see
   * `toWireMessages` (src/services/wireMessages.ts) — and it is not counted as
   * tokens.
   */
  subagentTraces?: SubagentTrace[];
  /**
   * A one-line statement of the room left before compaction, attached to the
   * last tool result of a tool-call turn (see `services/budgetNote.ts`).
   *
   * LLM-only and in memory only: `toWireMessages` folds it into the result's
   * text when a request is built, it is never shown in the page, never saved
   * to the database, and is dropped by every compaction.
   */
  budgetNote?: string;
  /**
   * Parts of this message that are left out of requests and token counts,
   * because the model or the automatic safety net removed them
   * (`services/historyPruning.ts`). Saved with the message; the fields
   * themselves are never changed. Never sent to a model.
   */
  pruned?: PruneMark;
  /**
   * ISO-8601 timestamp captured at the moment the user pressed Enter.
   * Persisted in the messages table for every user-role row. Used by the
   * chat route to optionally inject a `[Sent …]` header into the LLM-bound
   * copy of the message; the field itself is stripped before the LLM call.
   */
  createdAt?: string;
}

/** How a notice step is shown: muted, amber or red. */
export type SubagentNoticeTone = 'info' | 'warning' | 'error';

/**
 * One piece of a sub-agent's transcript (docs/SUBAGENT_BUBBLES_PLAN.md §3.1).
 * `turn` numbers the agent's model calls: every call, a retried one included,
 * gets a new number, so a failed attempt's steps can be named and dropped.
 * Steps are only appended, or the last one extended, by
 * `applySubagentStepEvent` (src/services/subagentSteps.ts), the one rule the
 * server and the page share.
 *
 * A `tool` step is one tool the agent ran (Phase 2): its card holds the
 * arguments, the progress lines and, once it finished, the result. The FULL
 * text is kept (the owner's decision D5): the card shows the first or last
 * part and a "Show all" control, and nothing is cut when the trace is saved.
 */
export type SubagentStep =
  | { kind: 'thinking'; turn: number; text: string }
  | { kind: 'text'; turn: number; text: string }
  | { kind: 'notice'; turn: number; text: string; tone: SubagentNoticeTone }
  | {
      kind: 'tool';
      turn: number;
      /**
       * The card's key within this agent, `<turn>.<index>` (the index of the
       * call in that turn's list). Made by the sub-agent loop, NOT the
       * provider's call id: Ollama may send none, and providers reuse ids
       * across turns (`call_1` every turn), so the provider's id cannot
       * name one card.
       */
      callId: string;
      name: string;
      /** The arguments as JSON text, as the model sent them. */
      arguments: string;
      /** Progress lines, newline-joined. */
      progress: string;
      /** Absent while the tool runs, and on a card whose run was interrupted. */
      result?: SubagentToolResult;
    };

/** What a sub-agent's tool returned: the full text the agent's model read. */
export interface SubagentToolResult {
  text: string;
  /** Set where the failure is known (a throw, a refusal, a rejection), never guessed from the text. */
  isError: boolean;
  /** How many images came back (`fetch_image`). The images themselves are not kept in the trace. */
  images?: number;
}

/** A stopped or failed sub-agent's saved run, as the page shows it. */
export interface SubagentSavedRun {
  handle: string;
  status: 'stopped' | 'failed';
}

/**
 * One sub-agent's transcript.
 *
 * A trace written since Phase 1 has `steps` and no `content`. A trace saved
 * before it has `content` only (one flat text) and is drawn as it always was;
 * it is never converted, because the flat text cannot be split reliably.
 */
export interface SubagentTrace {
  /** The canonical agent id (`canonicalSubagentId`). */
  agentId: string;
  /** LEGACY: the flat text of a trace saved before steps existed. */
  content?: string;
  /** What the agent did, in order. */
  steps?: SubagentStep[];
  /** The turn whose text is the agent's final report (set from Phase 3). */
  finalTurn?: number;
  /**
   * The saved run (`subagent_runs`) this agent can be resumed from, set when it
   * was stopped or failed. Shown as a badge; `resume_subagent` is how it is used.
   */
  savedRun?: SubagentSavedRun;
  /**
   * The agent's context usage as last reported while it ran (live-only: never
   * saved, so it is gone after the end-of-turn reload). Shown in the trace's
   * header so the user can see how close the agent is to compacting.
   */
  contextUsage?: SubagentContextUsage;
}

/**
 * How full a sub-agent's context window is. `usedTokens` is the SAME local
 * estimate the sub-agent's compaction gate compares against `compactAtTokens`
 * (`countMessagesTokens`, uncalibrated, tool schemas excluded), so the header
 * and the moment compaction fires agree. `windowTokens` and `compactAtTokens`
 * are 0 when the agent has no window (compaction is then off).
 */
export interface SubagentContextUsage {
  usedTokens: number;
  windowTokens: number;
  compactAtTokens: number;
}

export interface ChatApiResponse {
  model: string;
  created_at: string;
  message: ChatMessage;
  done: boolean;
  done_reason?: string;
  total_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  eval_count?: number;
  eval_duration?: number;
}

export interface ChatParams {
  model: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  numCtx: number;
  /**
   * Boolean think flag — passed verbatim to Ollama's `think` field.
   * Coexists with `reasoningEffort` (for OpenAI-compatible providers);
   * each adapter consumes whichever it understands.
   */
  think?: boolean;
  /**
   * Canonical reasoning effort for OpenAI-compatible providers. Maps
   * to the wire `reasoning_effort` field:
   *   - 'off'    → 'none'   (explicit off; required for models with
   *                        reasoning forced on by the provider)
   *   - 'none'   → 'none'
   *   - 'minimal'→ 'minimal'
   *   - 'low'    → 'low'
   *   - 'medium' → 'medium'
   *   - 'high'   → 'high'
   *   - 'xhigh'  → 'xhigh'
   *   - 'max'    → 'max'
   *
   * When set, the OpenAI-compatible adapter emits the corresponding
   * value regardless of whether `tools` is present. Coexists with
   * `think`. The Ollama adapter also consumes it, mapping it to
   * Ollama's `think` level field (see `ollamaThinkValue`).
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * When false, omit image attachments from the outgoing prompt payload.
   * Undefined means unknown and preserves any existing image data.
   */
  visionSupported?: boolean;
  /**
   * Per-parameter sampling support verdicts for the active model,
   * pre-resolved by the chat route via `resolveSamplingParamSupportMap`
   * (see `src/services/samplingParamsCache.ts`). The openai-compatible
   * adapter consults this map before materializing each field in
   * `options` (e.g. `temperature`, `top_p`) onto the outgoing payload.
   * Undefined means every param is treated as supported — the adapter's
   * optimistic default for both openai-compatible and Ollama providers.
   */
  samplingParamSupport?: Record<string, { state: 'supported' | 'unsupported'; source: string }>;
  /**
   * Canonical maximum number of tokens the model may generate.
   * Each adapter maps this to its provider-specific field:
   *   - Ollama          → options.num_predict
   *   - OpenAI-compatible → max_output_tokens (Responses API)
   *
   * Prefer this over setting `options.num_predict` / `options.max_tokens`
   * directly; the adapter guarantees correct translation.
   */
  maxOutputTokens?: number;
  options?: Record<string, unknown>;
  signal?: AbortSignal;
  format?: string | Record<string, unknown>;
}

export interface StreamChatParams extends ChatParams {
  signal?: AbortSignal;
  timeoutMs?: number | undefined;
}

export interface LlmModelDetails {
  parent_model?: string;
  format?: string;
  family?: string;
  families?: string[] | null;
  parameter_size?: string;
  quantization_level?: string;
  [key: string]: unknown;
}

export interface LlmModelInfo {
  modelfile?: string;
  parameters?: string;
  template?: string;
  system?: string;
  model_info?: Record<string, unknown>;
  details?: LlmModelDetails;
  messages?: ChatMessage[];
  capabilities?: string[];
  [key: string]: unknown;
}

export interface LlmModel {
  name: string;
  /** Human-readable label to show in the UI (e.g. OpenRouter's `name`). */
  displayName?: string;
  model?: string;
  modified_at?: string;
  size?: number;
  digest?: string;
  details?: LlmModelDetails;
  [key: string]: unknown;
}

export interface LlmTurnStats {
  promptEvalCount: number;
  evalCount: number;
  totalDuration?: number;
  promptEvalDuration?: number;
  evalDuration?: number;
  loadDuration?: number;
}

export interface LlmAdapter {
  readonly id: LlmProvider;
  /**
   * Build the adapter-scoped axios client for this request. Adapters that
   * need per-request headers (e.g. OpenAI-compatible Authorization) create
   * a fresh client here so concurrent requests cannot leak each other's
   * credentials. Adapters that don't need per-request state may return the
   * shared `axios` default.
   */
  buildRequestClient(ctx: LlmRequestContext): AxiosLike;
  fetchModels(ctx: LlmRequestContext): Promise<LlmModel[]>;
  /**
   * Fetch metadata for a single model. Adapters that can resolve per-model
   * info directly (e.g. Ollama's `/api/show`) ignore the optional
   * `preFetchedModels` argument. Adapters whose upstream has no per-model
   * endpoint (e.g. OpenAI-compatible) MAY use a pre-fetched list to skip
   * a redundant network round-trip when the caller already has the list.
   */
  fetchModelInfo(
    ctx: LlmRequestContext,
    modelName: string,
    preFetchedModels?: LlmModel[]
  ): Promise<LlmModelInfo>;
  getModelContextLimit(modelInfo: LlmModelInfo): number | null;
  sendChat(
    ctx: LlmRequestContext,
    params: ChatParams,
    onChunk?: (chunk: ChatApiResponse) => void,
    timeoutMs?: number,
    signal?: AbortSignal
  ): Promise<ChatApiResponse>;
  sendChatStream(ctx: LlmRequestContext, params: StreamChatParams): AsyncGenerator<ChatApiResponse>;
  getApiErrorMessage(error: unknown): Promise<string>;
  getTurnStats(response: ChatApiResponse): LlmTurnStats | null;
  /**
   * If implemented, returns the runtime context length that the provider
   * has actually allocated to a currently-loaded runner, or null if the
   * model is not loaded or the value is unavailable. Used to prefer the
   * effective cap over the modelfile's declared value when reconciling
   * the model context limit.
   */
  fetchRunningModelContextLength?(
    ctx: LlmRequestContext,
    modelName: string
  ): Promise<number | null>;
  /**
   * If implemented, returns a map of sampling-parameter name to whether
   * the given model supports it. Implementations consult their upstream's
   * metadata endpoint (e.g. OpenRouter's `/v1/models` endpoint, which
   * returns a `supported_parameters` list per model). Adapters whose
   * upstream does not surface per-parameter capability (e.g. Ollama)
   * should NOT implement this method and let the cache layer fall back
   * to the provider default of `'supported'` for every param.
   *
   * The chat route calls this once per turn and feeds the result into
   * `resolveSamplingParamSupportMap` (see `src/services/samplingParamsCache.ts`)
   * so the adapter's request builder can consult the cache synchronously.
   */
  fetchSamplingParamSupport?(
    ctx: LlmRequestContext,
    modelName: string
  ): Promise<Partial<Record<string, boolean>> | undefined>;
}
