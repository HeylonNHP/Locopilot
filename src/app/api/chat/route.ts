/**
 * POST /api/chat – Streaming AI chat route with tool-calling loop.
 *
 * The client sends:
 *   { messages, model, sessionId?, baseUrl?,
 *     completionMode?, maxPromptLoopIterations? }
 *
 * The context window is the server's to decide (`resolveNumCtxForModel`): the
 * saved setting, capped by the model's maximum. A `numCtx` in the body is not
 * read.
 *
 * The server runs the full AI agent loop (LLM → tools → LLM → …) and
 * streams back Server-Sent Events (SSE) for every incremental update.
 *
 * Full SSE contract (event names and payload shapes) lives in
 * src/types/sse.ts so the producer and consumers stay in sync.
 * Highlights:
 *   event: thinking\ndata: {"content":"…"}\n\n
 *   event: chunk\ndata: {"content":"…"}\n\n
 *   event: tool_call\ndata: {"name":"…","arguments":{…}}\n\n
 *   event: tool_result\ndata: {"name":"…","result":"…","duration":123}\n\n
 *   event: status\ndata: {"phase":"thinking"|"responding"|"tools"|"truncated"|"completeness-check","tokensUsed":N,"tokenLimit":N}\n\n
 *   event: done\ndata: {"content":"…","thinking":"…","sessionId":N,"tokenStats":{…},"doneReason":"stop"|"length"}\n\n
 *   event: error\ndata: {"message":"…"}\n\n
 */

import { type NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';

import type { DoneReason } from '@/app/lib/chatStore';
import type {
  SubagentContextUsage,
  SubagentToolResult,
  ToolDefinition,
} from '@/services/adapters/llmAdapter';
import type { ContextBreakdown } from '@/types/contextBreakdown';

import {
  type ApprovalDecision,
  resolveApproval,
  waitForApproval,
} from '@/app/lib/approvalRegistry';
import { debugLog } from '@/app/lib/debugLogger';
import { logger } from '@/app/lib/logger';
import {
  acknowledgeModelSwitch,
  peekModelSwitch,
  registerActiveTurn,
  unregisterActiveTurn,
} from '@/app/lib/modelSwitchRegistry';
import { enqueueSessionRename, enqueueSessionWrite } from '@/app/lib/sessionWriteQueue';
import { clearSteerMessages, drainSteerMessages } from '@/app/lib/steerRegistry';
import {
  DEFAULT_OLLAMA_CHAT_TIMEOUT_MS,
  DEFAULT_SESSION_NAME,
  DEFAULT_WEB_SEARCH_MAX_QUERIES,
  DEFAULT_WEB_SEARCH_PER_PAGE_CHAR_LIMIT,
  DEFAULT_WEB_SEARCH_RESULTS_PER_QUERY,
  HTTP_BAD_REQUEST,
  MAX_COMPACTION_FAILURES_PER_TURN,
  MAX_MERMAID_RECOVERY_ATTEMPTS,
  MCP_TOOL_SEARCH_THRESHOLD,
  SSE_CONTENT_TYPE,
  TPS_STATUS_MIN_INTERVAL_MS,
} from '@/constants';
import { getMCPToolsForRequest, parseMCPToolName } from '@/mcp';
import {
  attachBudgetNote,
  BUDGET_NOTE_RECLAIM_FROM_RATIO,
  formatBudgetNote,
  stripBudgetNotes,
} from '@/services/budgetNote';
import { recordDiscoveredCap } from '@/services/capResolver';
import { isChatMessage } from '@/services/chatMessageGuard';
import { createSystemPrompt } from '@/services/chatSession';
import {
  compactHistory,
  computeCompactionTriggerTokens,
  pickCompactionDirective,
  SYNTHETIC_NUDGE_END,
  SYNTHETIC_NUDGE_MARKER,
} from '@/services/compact';
import { RECENT_FILES_LOAD_LIMIT } from '@/services/compact/constants';
import { resolveCompactionSelection } from '@/services/compactionSelection';
import {
  DEFAULT_MAX_PROMPT_LOOP_ITERATIONS,
  DEFAULT_OLLAMA_BASE_URL,
  resolveWebSearchRequestTimeoutMs,
} from '@/services/configDefaults';
import { loadConfig, readConfig } from '@/services/configManager';
import {
  computeTurnContextBreakdown,
  messagesSentInLastCall,
  statsForFlush,
} from '@/services/contextBreakdown';
import { ContextPruning } from '@/services/contextPruningController';
import {
  compactionModelServiceProblem,
  compactionProblemFor,
  configProblemFor,
  planModelSwitch,
  providerNotConfiguredMessage,
} from '@/services/contextWindow/configProblem';
import { resolveNumCtx } from '@/services/contextWindow/resolveNumCtx';
import {
  buildEmptyResponseRecoveryNudge,
  EmptyResponseRecoveryTracker,
  hasMeaningfulAssistantContent,
} from '@/services/emptyResponseRecovery';
import {
  createSession,
  getSessionName,
  loadRecentFiles,
  recordContextEvent,
  renameSession,
  sessionExists,
} from '@/services/history';
import { MANAGE_CONTEXT_TOOL, syncPruneMarks } from '@/services/historyPruning';
import {
  buildLlmRequestContext,
  type ChatMessage,
  fetchLlmModelInfo,
  getLlmApiErrorMessage,
  getLlmModelSamplingParamSupportAsync,
  getLlmModelVisionSupportAsync,
  type LlmRequestContext,
  recordDiscoveredUnsupportedParam,
  type SamplingParamName,
  selectLlmAdapter,
  sendLlmChatStream,
  type StreamChatParams,
} from '@/services/llm';
import {
  classifyContextLimitError,
  parseContextLimitFromError,
  parseUnsupportedParamFromError,
  parseVisionUnsupportedFromError,
} from '@/services/llmContextLimit';
import {
  buildMermaidRecoveryNudge,
  mayContainMermaidFence,
  MermaidRecoveryTracker,
  validateMermaidFences,
} from '@/services/mermaidRecovery';
import { checkCompleteness } from '@/services/promptLoop';
import {
  buildProviderRequestContext,
  getNormalizedProviders,
  resolveProvider,
  resolveProviderRequestContext,
} from '@/services/providerResolver';
import { countInFlightBatchTokens } from '@/services/requestInputTokens';
import {
  type CompactionSelection,
  compactionSelectionFromPayload,
  legacyCompactionFallbackModel,
  resolveCreationSelection,
} from '@/services/sessionSelection';
import {
  discoverSkills,
  getAllowedToolsFromSkills,
  getEnabledSkills,
  loadSkillState,
} from '@/services/skillManager';
import { isSpecialTokenStrippingEnabled } from '@/services/specialTokenSetting';
import { SubagentTraceBook } from '@/services/subagentTraces';
import { maybeStripSpecialTokens, sanitizeChatMessage } from '@/services/textUtils';
import { generateSessionTitle, sanitizeContentForTitle } from '@/services/titleGeneration';
import { generateFallbackTitle } from '@/services/titleUtils';
import { recordTokenCalibrationSample } from '@/services/tokenCalibration';
import {
  countCalibratedTextTokens,
  countMessagesTokens,
  countRawMessagesTokens,
} from '@/services/tokenizer';
import {
  type CleanTurnStats,
  extractTurnStats,
  LiveThroughputMeter,
  TurnThroughputAggregator,
} from '@/services/tokenThroughput';
import { maybeInjectPromptTimestamp } from '@/services/userMessageStamp';
import { recordDiscoveredNonVision } from '@/services/visionCache';
import { filterGrantedMCPTools, isAutoApprovedMCPTarget } from '@/tools/impl/mcpTool';
import { enterRequestScope, withRunCommandRedactionState } from '@/tools/impl/runCommandTool';
import { type AgentLineOptions, canonicalSubagentId } from '@/tools/toolOutput';
import {
  handleToolCall,
  type RequestContext,
  sanitize,
  type ToolOutputSink,
  TOOLS,
} from '@/tools/tools';
import { mwmblKeyFromEnv } from '@/tools/web/mwmblSearch';
import { findOllamaSearchTarget } from '@/tools/web/ollamaSearch';
import { tavilyKeyFromEnv } from '@/tools/web/tavilySearch';
import { getAgentWorkingDirectory, WorkingDirectoryScope } from '@/tools/workingDirectory';
import {
  type CompactionReasoningEffort,
  type Config,
  isCompactionReasoningEffort,
  isReasoningEffort,
  type ProviderConfig,
  type ReasoningEffort,
  resolveCompactionReasoningEffort,
} from '@/types/chatConfig';

import { createSseStream, isRetryableError } from './sseStream';

// Prevent static generation – this route must always run on the server.
export const dynamic = 'force-dynamic';

const VALID_DONE_REASONS = new Set(['stop', 'length', 'load', 'unload']);

/**
 * The standard sampling-param registry the openai-compatible adapter
 * materializes onto outgoing requests. Re-exported here so the chat
 * route's reactive 400-driven discovery block can map an upstream's
 * param name onto a known entry without re-importing the registry
 * from the cache module.
 */
const KNOWN_SAMPLING_PARAMS = new Set<string>([
  'temperature',
  'top_p',
  'frequency_penalty',
  'presence_penalty',
  'seed',
  'stop',
  'logit_bias',
]);

function isKnownSamplingParam(name: string): boolean {
  return KNOWN_SAMPLING_PARAMS.has(name);
}

/** Compare two persisted messages for the initial-state merge. */
function messagesEqual(a: ChatMessage, b: ChatMessage): boolean {
  if (a.role !== b.role) return false;
  if (a.content !== b.content) return false;
  if (a.role === 'tool' || b.role === 'tool') {
    // Tool messages are identified by tool_call_id. Content is already
    // compared above, but we repeat the check here so this branch is
    // self-contained and defensive against display-only client artifacts
    // that may share a position but have a different payload.
    const aTool = a as { role: 'tool'; tool_call_id?: string; content: string };
    const bTool = b as { role: 'tool'; tool_call_id?: string; content: string };
    if (aTool.tool_call_id !== bTool.tool_call_id) return false;
    if (aTool.content !== bTool.content) return false;
    return true;
  }
  const aMsg = a as ChatMessage;
  const bMsg = b as ChatMessage;
  if (aMsg.tool_calls || bMsg.tool_calls) {
    return JSON.stringify(aMsg.tool_calls) === JSON.stringify(bMsg.tool_calls);
  }
  return true;
}

/**
 * Merge the client's view of the conversation into the freshly-loaded DB state.
 * Preserves any messages already persisted (e.g. from a concurrent tab) and
 * appends only the client messages that are new.
 */
function mergeClientMessages(fresh: ChatMessage[], client: ChatMessage[]): ChatMessage[] {
  let prefix = 0;
  const maxPrefix = Math.min(fresh.length, client.length);
  while (prefix < maxPrefix && messagesEqual(fresh[prefix]!, client[prefix]!)) {
    prefix++;
  }
  return [
    ...fresh,
    ...client.slice(prefix).filter((message) => {
      // Client-only messages have no durable identity yet and must be appended.
      // A numeric ID that is absent from fresh was removed or replaced while
      // this request was in flight; do not resurrect that stale row.
      return (
        typeof message.id !== 'number' || fresh.some((persisted) => persisted.id === message.id)
      );
    }),
  ];
}

export async function POST(req: NextRequest): Promise<Response> {
  // Per-request correlation ID for debug tracing.
  const requestId = randomUUID();
  // Build a context object for debugLog that only includes sessionId when defined
  // (required because exactOptionalPropertyTypes forbids explicit undefined).
  const logCtx = (sid: number | undefined): { requestId: string; sessionId?: number } => ({
    requestId,
    ...(sid === undefined ? {} : { sessionId: sid }),
  });
  // ── Parse & validate the request body ──────────────────────────────
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return new Response(
      `event: error\ndata: ${JSON.stringify({ message: 'Invalid JSON body' })}\n\n`,
      {
        status: HTTP_BAD_REQUEST,
        headers: { 'Content-Type': SSE_CONTENT_TYPE },
      }
    );
  }

  const messages: ChatMessage[] = body.messages as ChatMessage[];
  // Mutable for the whole turn: /api/chat/switch-model can hot-swap the
  // model between tool-call loop iterations. See applyPendingModelSwitch.
  let model: string = body.model as string;
  const sessionId: number | undefined = body.sessionId as number | undefined;
  const baseUrl: string | undefined = body.baseUrl as string | undefined;
  // The provider id is normalised the way `requestProblemFor` normalises
  // it: trimmed, and a blank id means "no id". The preflight and the
  // runtime must read the SAME id, or the gate and the call disagree
  // about which provider the turn runs on.
  const providerId: string | undefined =
    typeof body.providerId === 'string' && body.providerId.trim()
      ? body.providerId.trim()
      : undefined;
  const compactionPayload = {
    compaction: body.compaction,
    // The LEGACY flat pair, still read for a tab that was open before the
    // pair became one value. Read in ONE place —
    // `compactionSelectionFromPayload` — so there is a single answer to
    // "what does a stale tab send".
    compactionModel: body.compactionModel,
    compactionProviderId: body.compactionProviderId,
  };
  const reasoningEffortRaw: unknown = body.reasoningEffort;
  const reasoningEffort: ReasoningEffort | undefined = isReasoningEffort(reasoningEffortRaw)
    ? reasoningEffortRaw
    : undefined;
  const compactionReasoningEffortRaw: unknown = body.compactionReasoningEffort;
  const compactionReasoningEffort: CompactionReasoningEffort | undefined =
    isCompactionReasoningEffort(compactionReasoningEffortRaw)
      ? compactionReasoningEffortRaw
      : undefined;

  /**
   * The level a turn runs at: the conversation's own pin from the body, then
   * the saved default. The client OMITS the field when the conversation
   * inherits, so the server's resolution is the only copy of this rule.
   */
  const resolveReasoningEffort = (cfg: Config | null): ReasoningEffort =>
    reasoningEffort ?? cfg?.reasoningEffort ?? 'off';
  // The compaction choice itself (a level, or "same as main model"). It is
  // turned into a level once the main level is known, at turn start.
  const compactionReasoningChoice = (cfg: Config | null): CompactionReasoningEffort =>
    compactionReasoningEffort ?? cfg?.compactionReasoningEffort ?? 'off';
  const chatTimeoutMs: number | undefined = body.chatTimeoutMs as number | undefined;
  const completionMode: string | undefined = body.completionMode as string | undefined;
  const maxPromptLoopIterations: number | undefined = body.maxPromptLoopIterations as
    | number
    | undefined;

  // -- Validation ------------------------------------------------
  if (typeof model !== 'string' || !model.trim()) {
    return new Response(
      `event: error\ndata: ${JSON.stringify({ message: 'Model name is required' })}\n\n`,
      {
        status: HTTP_BAD_REQUEST,
        headers: { 'Content-Type': SSE_CONTENT_TYPE },
      }
    );
  }

  if (!Array.isArray(messages) || messages.length === 0 || !messages.every(isChatMessage)) {
    return new Response(
      `event: error\ndata: ${JSON.stringify({ message: 'Messages array is required and must contain valid message objects' })}\n\n`,
      {
        status: HTTP_BAD_REQUEST,
        headers: { 'Content-Type': SSE_CONTENT_TYPE },
      }
    );
  }

  // Refused before any model call when the saved config cannot run this turn:
  // unreadable (never overwritten), no model chosen yet, or no context size.
  // See src/services/contextWindow/configProblem.ts.
  const savedConfig = await readConfig();
  if (!savedConfig.ok) {
    return new Response(
      `event: error\ndata: ${JSON.stringify({ message: savedConfig.message })}\n\n`,
      { status: 503, headers: { 'Content-Type': SSE_CONTENT_TYPE } }
    );
  }
  // The reasoning levels this TURN runs at, resolved once. A later edit to a
  // default (or a mid-turn model switch) does not move a turn that is already
  // under way — the same policy as the saved context window at turn start.
  const turnReasoningEffort = resolveReasoningEffort(savedConfig.config);
  const turnCompactionReasoningEffort = resolveCompactionReasoningEffort(
    compactionReasoningChoice(savedConfig.config),
    turnReasoningEffort
  );
  // The conversation's own compaction selection — ONE value. The body carries
  // it; the global pair comes from the saved config. A body that names a
  // compaction model WITHOUT the provider that serves it is REFUSED (400):
  // that is the state that sent a compaction model to an endpoint that did
  // not have it, and a silent repair would be the wrong endpoint again.
  //
  // The legacy flat pair is read here too (a tab open before the change),
  // and its model-without-provider is refused the same way.
  const parsedCompaction = compactionSelectionFromPayload(
    compactionPayload,
    legacyCompactionFallbackModel(savedConfig.config.compactionModel, model)
  );
  if (!parsedCompaction.ok) {
    return new Response(
      `event: error\ndata: ${JSON.stringify({ message: parsedCompaction.error })}\n\n`,
      {
        status: HTTP_BAD_REQUEST,
        headers: { 'Content-Type': SSE_CONTENT_TYPE },
      }
    );
  }
  // The conversation's own compaction selection — ONE value — and the
  // selection THIS TURN runs with. A mid-turn switch replaces it whole (see
  // `applyPendingModelSwitch`), so it is mutable: a second switch that
  // names no compaction must not fall back to the one the REQUEST carried.
  let sessionCompaction = parsedCompaction.selection;
  // The compaction half is checked with the SHARED resolver, so the chat, the
  // compact route and the title route cannot disagree about which provider
  // serves the compaction model.
  const turnProblem =
    configProblemFor(savedConfig.config, providerId, model) ??
    compactionProblemFor(savedConfig.config, {
      mainModel: model,
      // The provider this turn runs on - the same resolution the runtime
      // makes (`resolveProviderRequestContext(config, providerId, model)`).
      // The compaction inherits the MAIN provider when it has none of its
      // own, so the pair has to be checked against THIS provider: checked
      // against `providers[0]` instead, a turn pinned to a provider with no
      // default model would be refused for the wrong reason.
      mainProvider: resolveProvider(savedConfig.config, providerId, model),
      compaction: sessionCompaction,
    });
  if (turnProblem !== null) {
    return new Response(`event: error\ndata: ${JSON.stringify({ message: turnProblem })}\n\n`, {
      status: 409,
      headers: { 'Content-Type': SSE_CONTENT_TYPE },
    });
  }

  const typedMessages: ChatMessage[] = messages;

  const effectiveBaseUrl =
    typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : DEFAULT_OLLAMA_BASE_URL;

  // The window is resolved server-side from the saved setting and the model's
  // maximum (`resolveNumCtxForModel`, below, once the config is loaded). The
  // request body is not an input. Until that runs the value is 0, which every
  // gate on the window already reads as "no window" (auto-compaction, the
  // sub-agent guards). The preflight above refuses a turn that has no window,
  // so 0 never reaches a model call.
  let effectiveNumCtx = 0;
  /** The model's runtime cap as known to the resolver, or null if unknown. */
  let modelContextLimit: number | null = null;

  const effectiveChatTimeoutMs =
    typeof chatTimeoutMs === 'number' && Number.isFinite(chatTimeoutMs) && chatTimeoutMs > 0
      ? Math.floor(chatTimeoutMs)
      : DEFAULT_OLLAMA_CHAT_TIMEOUT_MS;

  const parsedSessionId = typeof sessionId === 'number' ? sessionId : undefined;

  const effectiveCompletionMode =
    typeof completionMode === 'string' && completionMode === 'prompt-loop'
      ? 'prompt-loop'
      : 'normal';

  const effectiveMaxPromptLoopIterations =
    typeof maxPromptLoopIterations === 'number' && Number.isFinite(maxPromptLoopIterations)
      ? Math.max(0, Math.floor(maxPromptLoopIterations))
      : DEFAULT_MAX_PROMPT_LOOP_ITERATIONS;

  // Capture the last user-role message from the incoming request as the
  // "original user request" for the prompt-loop judge.
  let originalUserRequest: string | null = null;
  for (let i = typedMessages.length - 1; i >= 0; i--) {
    const m = typedMessages[i];
    if (!m) continue;
    if (m.role === 'user' && typeof m.content === 'string') {
      originalUserRequest = m.content;
      break;
    }
  }

  // Total judge checks across all outer-loop iterations (prevents counter
  // reset on continue outer).
  let promptLoopIterations = 0;

  // ── SSE streaming setup ───────────────────────────────────────────

  // Identity stamped on every SSE frame of this turn. `streamId` is the
  // per-request correlation id; `sessionId` starts as the session the client
  // asked for and is filled in when a brand-new chat is assigned one.
  const frameIdentity = {
    streamId: requestId,
    sessionId: parsedSessionId ?? null,
  };

  const stream = new ReadableStream({
    async start(controller): Promise<void> {
      // Create a per-request process registry so concurrent requests
      // cannot see each other's running commands.
      enterRequestScope();

      const { sendEvent, startKeepalive, stopKeepalive } = createSseStream(
        controller,
        () => frameIdentity
      );
      debugLog.diagnostic({
        layer: 'route',
        phase: 'request_start',
        requestId,
        sessionId: parsedSessionId,
        model: model as string,
        baseUrl: effectiveBaseUrl,
        messageCount: typedMessages.length,
      });
      startKeepalive();

      // Strip any system messages from the client and inject a fresh system prompt
      // so the model always sees the current date, tool definitions, and policy.
      const conversationMessages: ChatMessage[] = structuredClone(typedMessages);

      let finalContent = '';
      let finalThinking = '';
      // The compaction model this turn starts with. The conversation's own
      // selection is authoritative when it names a model; the persisted config
      // is consulted only when it does not (and only after
      // `resolveCompactionRuntime` runs).
      let effectiveCompactionModel: string =
        sessionCompaction.kind === 'explicit' ? sessionCompaction.model : (model as string);
      // Last authoritative token count from Ollama; used by the auto-compact
      // check so it stays anchored to the latest exact provider count.
      let lastAuthoritativeTokens = 0;
      // Auto-compaction failures in a row within this turn. With the wider
      // retry window a compaction that keeps failing would otherwise re-fire
      // on EVERY loop iteration — re-summarising the same history, burning the
      // same tokens, and pushing the turn further from a usable reply. Bounded
      // by MAX_COMPACTION_FAILURES_PER_TURN; reset on any success.
      let compactionFailureStreak = 0;
      // A provider's context-limit 400 that names no number (see
      // classifyContextLimitError): the next pass forces one compaction, and
      // the turn is sent again once. Both are per turn, so the retry is bounded.
      let compactionForcedByProvider = false;
      let providerLimitRetriedThisTurn = false;
      // Whether YOLO mode is active (set from config below). When true,
      // run_command skips the approval gate and executes unconditionally.
      let effectiveYolo = false;
      // Whether the user wants the LLM to see a `[Sent …]` header on
      // each user-role message. Read from config below (default true).
      // The created_at column is always populated regardless of this
      // flag, so toggling it later retroactively changes LLM visibility
      // for every persisted message.
      let effectivePromptTimestamps = true;
      // Whether the user wants the model to cite web-research sources as
      // numbered links. Read from config below (default true). The numbered
      // SOURCES block is always appended to tool results; this flag gates the
      // system-prompt directive and the tool-result reminder.
      let effectiveCiteSources = true;
      // Tracks consecutive empty assistant responses so the loop can retry
      // them (see src/services/emptyResponseRecovery.ts — the policy is
      // shared with the sub-agent loop).
      const emptyResponseRecovery = new EmptyResponseRecoveryTracker();
      // Tracks consecutive final responses rejected because one or more of
      // their ```mermaid fences failed to parse. Deliberately a SEPARATE
      // tracker from `emptyResponseRecovery` so the two recovery streaks
      // cannot starve each other (see src/services/mermaidRecovery.ts).
      // Must live outside the `outer:` loop — declaring it inside would
      // reset the streak on every iteration and the cap would never apply.
      const mermaidRecovery = new MermaidRecoveryTracker();
      // How many times auto-compaction has fired since this request (i.e.
      // since the user's last real prompt) began. Each real user message
      // starts a fresh request, so this counter needs no explicit reset —
      // it resets naturally per turn. Surfaced to the LLM in the
      // post-compaction nudge so it can adapt when it repeatedly hits the
      // context limit.
      let compactionsSinceLastPrompt = 0;
      // Facts for the budget note attached to each tool-call turn's last tool
      // result (see services/budgetNote.ts): when this request began and how
      // many tool calls it has made.
      const budgetRunStartedAt = Date.now();
      let toolCallsThisRequest = 0;
      // Context pruning (`manage_context` and the safety net before compaction).
      // Marks sit on `currentMessages`; a change to them must reach rows that
      // were saved earlier, which an append never touches.
      let pruneMarksDirty = false;
      let contextPruning: ContextPruning | undefined;
      let autoPruneToolResults = true;
      let contextPruningOffered = false;
      let compactionsThisRequest = 0;
      let turnEndRecorded = false;
      // Server-generated messages that have not yet been persisted.
      // flushSessionState appends these to the fresh DB message list.
      // Compaction uses a full replacement instead.
      const pendingAppends: ChatMessage[] = [];
      let pendingReplace: ChatMessage[] | null = null;
      // What each `run_subagents` call's agents printed, per call. The page's
      // bubbles are live only (the end-of-turn reload reads the database), so
      // each call's traces are persisted on the tool message that answers it —
      // see SubagentTraceBook for why they hang there and why the key is the
      // call id and not the agent id.
      const subagentTraces = new SubagentTraceBook();

      /**
       * Fold any steering messages still queued when the turn is wrapping up
       * into the persisted history, instead of letting them vanish because
       * no further loop iteration ever came along to drain them (e.g. a
       * message pinned to a sub-agent that never ran again before the batch
       * — and the turn — ended). This is a backstop only: the real
       * guarantee against losing a user's typed text is client-side (it
       * holds the draft until a matching `steer_applied` event arrives and
       * restores it to the composer otherwise).
       */
      function salvageSteerMessages(): void {
        if (activeSessionId === undefined) return;
        for (const steer of clearSteerMessages(activeSessionId)) {
          const steerMessage: ChatMessage = { role: 'user', content: steer.text };
          currentMessages.push(steerMessage);
          pendingAppends.push(steerMessage);
        }
      }

      async function flushSessionState(): Promise<{ ok: true } | { ok: false; error: string }> {
        if (activeSessionId === undefined) return { ok: true };
        const sessionId = activeSessionId;
        // Race: session may have been deleted mid-stream by another tab.
        if (!sessionExists(sessionId)) return { ok: true };

        // Run a single DB-write attempt with bounded retries. We retry
        // transient errors (disk-full, SQLite busy, FK violations, etc.)
        // inside flushSessionState rather than relying on the outer
        // catch to re-attempt: the outer catch's AbortError branch
        // covers the user-clicked-Stop case, but a transient write
        // failure during that path surfaces as a generic Error and
        // would otherwise drop sub-agent log bubbles forever. The
        // backoff is short (50ms x attempt) so the route does not
        // stall noticeably on a successful retry, and we keep
        // `pendingReplace` / `pendingAppends` intact between attempts
        // so every retry persists the SAME content the caller queued.
        // Each retry re-enters `enqueueSessionWrite`, which refetches
        // `loadSessionMessages` inside the queue - that's fine because
        // `db.transaction(...)` in updateSessionMessages rolls back on
        // throw, so a failed attempt leaves no partial rows.
        const writeAttempts = 3;
        const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

        async function writeOnce(
          attemptLabel: string,
          doWrite: () => Promise<void>
        ): Promise<{ ok: true } | { ok: false; error: string }> {
          let lastErr: unknown = undefined;
          for (let attempt = 1; attempt <= writeAttempts; attempt++) {
            try {
              await doWrite();
              return { ok: true };
            } catch (err) {
              lastErr = err;
              if (attempt < writeAttempts) {
                const backoffMs = 50 * attempt; // 50ms, 100ms between attempts
                logger.info('chat', `${attemptLabel} retry ${attempt}/${writeAttempts - 1}`, {
                  sessionId,
                  backoffMs,
                  error: err instanceof Error ? err.message : String(err),
                });
                await sleep(backoffMs);
              }
            }
          }
          const message = lastErr instanceof Error ? lastErr.message : 'Unknown write error';
          // Only surface `write_error` to the client after all retries
          // are exhausted - sending it and then succeeding on a later
          // attempt would be misleading.
          sendEvent('write_error', { message });
          return { ok: false, error: message };
        }

        if (pendingReplace) {
          const replacement = pendingReplace;
          const result = await writeOnce('flushSessionState pendingReplace', () =>
            enqueueSessionWrite(sessionId, () => replacement, {
              promptEvalCount,
              evalCount,
              ...statsForFlush({ replacing: true, breakdown: turnContextBreakdown }),
            })
          );
          if (!result.ok) {
            return result;
          }
          pendingReplace = null;
          pruneMarksDirty = false;
        } else if (pendingAppends.length > 0 || pruneMarksDirty) {
          const appends = [...pendingAppends];
          const syncMarks = pruneMarksDirty;
          const withAppends = (fresh: ChatMessage[]): ChatMessage[] => {
            const next = [...fresh, ...appends];
            return syncMarks ? syncPruneMarks(currentMessages, next) : next;
          };
          const result = await writeOnce('flushSessionState pendingAppends', () =>
            enqueueSessionWrite(sessionId, withAppends, {
              promptEvalCount,
              evalCount,
              ...statsForFlush({ replacing: false, breakdown: turnContextBreakdown }),
            })
          );
          if (!result.ok) {
            return result;
          }
          pendingAppends.length = 0;
          pruneMarksDirty = false;
        }
        return { ok: true };
      }

      /** One `turn_end` per turn that ran tools: the base for usage rates. */
      function recordTurnEnd(outcome: string): void {
        if (turnEndRecorded || toolCallsThisRequest === 0) return;
        turnEndRecorded = true;
        const stats = contextPruning?.stats;
        recordContextEvent({
          event: 'turn_end',
          sessionId: activeSessionId,
          requestId,
          windowTokens: effectiveNumCtx,
          detail: {
            outcome,
            toolOffered: contextPruningOffered,
            toolCalls: toolCallsThisRequest,
            modelPrunes: stats?.modelPrunes ?? 0,
            autoStubs: stats?.autoStubs ?? 0,
            savedTokens: stats?.savedTokens ?? 0,
            compactions: compactionsThisRequest,
          },
        });
      }

      const systemMessage: ChatMessage = {
        role: 'system',
        content: createSystemPrompt(undefined, effectiveYolo, effectiveCiteSources),
      };

      // Snapshot the client's original non-system messages in their original
      // order. The messages were validated on the way in (`isChatMessage`).
      const originalClientMessages: ChatMessage[] = conversationMessages.filter(
        (m) => m.role !== 'system'
      );

      // Build the LLM working array: system prompt + the client's messages.
      const currentMessages: ChatMessage[] = [systemMessage, ...originalClientMessages];

      // Defensive: some tool responses may have been lost (e.g. a request
      // was interrupted mid-tool-loop). OpenAI requires every assistant
      // tool_call to be immediately followed by tool messages responding
      // to each tool_call_id. Walk the history, assign missing ids to
      // orphaned tool responses in the same block, and insert synthesized
      // error responses for any ids that are still missing.
      const normalizedMessages: ChatMessage[] = [];
      debugLog.messageArraySummary('normalize: input', currentMessages, logCtx(parsedSessionId));
      for (let i = 0; i < currentMessages.length; i += 1) {
        const msg = currentMessages[i]!;
        normalizedMessages.push(msg);

        if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
          const expectedIds = msg.tool_calls.map((tc) => tc.id);
          const respondedIds = new Set<string>();
          const orphanToolMessages: ChatMessage[] = [];
          let j = i + 1;
          while (j < currentMessages.length && currentMessages[j]?.role === 'tool') {
            const toolMsg = currentMessages[j]!;
            if (toolMsg.tool_call_id) {
              respondedIds.add(toolMsg.tool_call_id);
            } else {
              orphanToolMessages.push(toolMsg);
              debugLog.toolMessage({
                layer: 'route',
                action: 'normalize',
                messageIndex: j,
                role: 'tool',
                hasToolCallId: false,
                tool_call_id: null,
                precedingAssistantToolCalls: msg.tool_calls.length,
                contentPreview: typeof toolMsg.content === 'string' ? toolMsg.content : '',
                note: 'orphan tool message (no tool_call_id) found in multi-tool block',
                ...logCtx(parsedSessionId),
              });
            }
            j += 1;
          }

          // Assign each orphan tool message a missing tool_call_id
          // in order, without removing or re-ordering messages.
          const missingIds = expectedIds.filter((id) => !respondedIds.has(id));
          for (const orphan of orphanToolMessages) {
            const missingId = missingIds.shift();
            if (!missingId) break;
            orphan.tool_call_id = missingId;
            debugLog.toolMessage({
              layer: 'route',
              action: 'normalize',
              role: 'tool',
              hasToolCallId: true,
              tool_call_id: missingId,
              precedingAssistantToolCalls: msg.tool_calls.length,
              contentPreview: typeof orphan.content === 'string' ? orphan.content : '',
              note: 'assigned missing tool_call_id to orphan tool message',
              ...logCtx(parsedSessionId),
            });
          }

          for (const toolId of missingIds) {
            const missingToolMessage: ChatMessage = {
              role: 'tool',
              content:
                '[Tool response missing: the tool call was recorded but no result was produced.]',
              tool_call_id: toolId,
            };
            normalizedMessages.push(missingToolMessage);
            pendingAppends.push(missingToolMessage);
            debugLog.toolMessage({
              layer: 'route',
              action: 'synthesize',
              messageIndex: normalizedMessages.length - 1,
              role: 'tool',
              hasToolCallId: true,
              tool_call_id: toolId,
              precedingAssistantToolCalls: msg.tool_calls.length,
              contentPreview: missingToolMessage.content,
              note: 'synthetic tool message inserted for missing tool_call_id',
              ...logCtx(parsedSessionId),
            });
          }
        }
      }
      currentMessages.splice(0, currentMessages.length, ...normalizedMessages);
      debugLog.messageArraySummary('normalize: output', currentMessages, logCtx(parsedSessionId));

      // ── Eagerly create the session so it appears in the sidebar immediately ──
      // If the client already has a session ID (resuming), use it as-is.
      // Otherwise create a placeholder session now and rename it once we have
      // the actual AI response content.
      let activeSessionId: number | undefined = parsedSessionId;
      let promptEvalCount = 0;
      let evalCount = 0;
      // The context-window breakdown snapshot for the StatusBar popover,
      // computed once at the end of a completed turn (see the `done` path).
      // `null` until then; an intermediate flush of the same turn keeps
      // whatever the database already holds (`SessionTokenStats.contextBreakdown`
      // absent = leave the stored snapshot alone).
      let turnContextBreakdown: ContextBreakdown | null = null;
      // Aggregates generation speed across every LLM call in this turn
      // (sum of counts / sum of durations), so a multi-call tool loop
      // reports the turn's true rate instead of "last call wins". See
      // src/services/tokenThroughput.ts for the shared policy.
      const turnThroughput = new TurnThroughputAggregator();

      // Fail fast if the client is trying to resume a session that was
      // deleted in another tab. Without this guard the server burns LLM
      // tokens and silently drops the result at the write stage.
      if (activeSessionId !== undefined && !sessionExists(activeSessionId)) {
        sendEvent('error', {
          message: 'Session not found. It may have been deleted in another tab.',
          sessionMissing: true,
        });
        controller.close();
        return;
      }

      // Hoisted so the outer `catch` (line 1792) can use it to format
      // a sensible error message.  The inner try block at 563 sets the
      // real value from the loaded config; this default is the
      // ollama-default fallback for the very rare case where the
      // error fires before config is loaded.
      let llmRequestContext: LlmRequestContext = buildLlmRequestContext({
        baseUrl: effectiveBaseUrl,
        requestId,
      });
      let activeProvider: ProviderConfig | null = null;
      // Resolved after the main provider and effective main context size are
      // known. A missing or stale explicit provider ID deliberately falls back
      // to this main request context rather than another configured provider.
      let compactionLlmRequestContext: LlmRequestContext = llmRequestContext;
      let compactionNumCtx = effectiveNumCtx;
      /**
       * The per-request tool context. Declared here (not inside the `try`
       * below) because `adoptDiscoveredContextLimit` — which the reactive
       * `catch` at the bottom of this handler also calls — has to be able to
       * reach it; declarations inside a `try` block are not visible to that
       * block's sibling `catch` clause.
       */
      let requestContext: RequestContext;

      /**
       * Fold a context-window cap that a provider just disclosed into this
       * request's state.
       *
       * Shared by two callers that must never drift:
       *
       *   1. The reactive 400 branch in this handler's `catch` below — the
       *      main loop's own LLM call was rejected, so the error body is
       *      parsed here.
       *   2. `SubAgentConfig.onContextLimitDiscovered` — a sub-agent runs its
       *      own LLM calls, so a provider 400 from *inside* `run_subagents`
       *      never reaches the `catch` above. Without this hook the main loop
       *      finishes the turn still believing the stale (too large) cap, and
       *      the client keeps showing it.
       *
       * `effectiveNumCtx` is only ever *lowered*: the discovery means "you
       * may not plan for more than N tokens", so it can never raise a ceiling
       * that the user or the cap resolver deliberately chose below the
       * server's window.
       */
      const adoptDiscoveredContextLimit = (cap: number): void => {
        if (!Number.isFinite(cap) || cap <= 0) {
          return;
        }

        effectiveNumCtx = Math.min(effectiveNumCtx, cap);
        modelContextLimit = cap;
        recordDiscoveredCap(
          {
            baseUrl: activeProvider?.baseUrl ?? effectiveBaseUrl,
            provider: activeProvider?.provider,
          },
          model as string,
          cap
        );

        // Keep the request-scoped copies in step with the resolved value:
        // `requestContext` is the object every tool sees (`read_file`,
        // `read_pdf` and `fetch_url` read `numCtx` off it for their token
        // warnings), and a mid-turn model switch re-applies
        // `effectiveNumCtx` to it. Guarded because an early failure inside
        // the `try` below can reach this branch before the context exists.
        if (requestContext) {
          requestContext.numCtx = effectiveNumCtx;
        }

        // The main loop's compaction request has its own (provider, model,
        // numCtx) triple. When it points at the same server+model that just
        // rejected us it inherited the same over-estimate, so the compaction
        // call itself would 400 with the identical error.
        const compactionRuntimeMatches =
          effectiveCompactionModel === (model as string) &&
          (compactionLlmRequestContext.baseUrl ?? effectiveBaseUrl) ===
            (activeProvider?.baseUrl ?? effectiveBaseUrl);
        if (compactionRuntimeMatches) {
          compactionNumCtx = Math.min(compactionNumCtx, cap);
        }

        try {
          sendEvent('status', {
            phase: 'context_limit_adjusted',
            tokenLimit: effectiveNumCtx,
            modelContextLimit: cap,
          });
        } catch {
          // Controller may already be closed – ignore.
        }
      };

      try {
        if (!activeSessionId) {
          // The conversation is born with the selection this turn runs on, so
          // it keeps that model when it is opened again later. The frame
          // carries the same selection, so the browser can build its row from
          // what was stored rather than from what happens to be on screen.
          // The levels go through the SAME helper as POST /api/sessions: the
          // body's pin, else the saved default, else 'off'. The compaction
          // choice is stored AS CHOSEN (it may be "same as main"), not as the
          // level this turn resolved it to - otherwise the conversation would
          // freeze at today's main level and stop following it.
          const selection = resolveCreationSelection(
            {
              model: model as string,
              providerId: providerId ?? null,
              // The compaction selection is ONE value. A conversation the
              // request did not pin compacts with the global default, which is
              // how the server reads it everywhere else.
              compaction: sessionCompaction,
              reasoningEffort: reasoningEffort ?? null,
              compactionReasoningEffort: compactionReasoningEffort ?? null,
            },
            {
              reasoningEffort: savedConfig.config?.reasoningEffort,
              compactionReasoningEffort: savedConfig.config?.compactionReasoningEffort,
            }
          );
          activeSessionId = createSession(DEFAULT_SESSION_NAME, selection);
          // From here on every frame names the session the turn belongs to.
          frameIdentity.sessionId = activeSessionId;
          sendEvent('session_created', { sessionId: activeSessionId, ...selection });
        }
        // Accept mid-turn model switches for this session from now until the
        // finally block below deregisters the turn.
        registerActiveTurn(activeSessionId, requestId);

        // Persist the client's messages as the base state for this request.  Merging avoids clobbering any
        // messages written concurrently from another tab.
        await enqueueSessionWrite(activeSessionId, (fresh) => {
          debugLog.messageArraySummary('merge: fresh (DB)', fresh, logCtx(activeSessionId));
          debugLog.messageArraySummary(
            'merge: client',
            originalClientMessages,
            logCtx(activeSessionId)
          );
          originalClientMessages.forEach((m, idx) => {
            if (m.role === 'tool' && !m.tool_call_id) {
              debugLog.toolMessage({
                layer: 'route',
                action: 'merge',
                messageIndex: idx,
                role: m.role,
                hasToolCallId: false,
                tool_call_id: null,
                precedingAssistantToolCalls: 0,
                contentPreview: typeof m.content === 'string' ? m.content : '',
                note: 'client tool message has no tool_call_id',
                ...logCtx(activeSessionId),
              });
            }
          });
          const merged = mergeClientMessages(fresh, originalClientMessages);
          // The saved marks are the authority: the client's copy of an
          // earlier message may be older than a prune or a restore.
          currentMessages.splice(
            0,
            currentMessages.length,
            ...syncPruneMarks(fresh, currentMessages)
          );
          debugLog.messageArraySummary('merge: result', merged, logCtx(activeSessionId));
          return merged;
        });
        // Per-request MCP approval set. Mutated in place when the user
        // resolves an approval_request event for a specific mcp_call.
        const mcpApprovalsSet = new Set<string>();

        // Per-request working-directory scope — a stable identity token
        // so that `run_command`'s `cd` tracking persists across all
        // tool calls within this HTTP request (previously broken because
        // fresh ToolOutputSink objects were created per tool call).
        const workingDirectoryScope = new WorkingDirectoryScope();

        // Load runtime tool configuration from disk so that web search
        // and YOLO settings reflect the latest user preferences.
        // Build per-request context from config (no global state setters).
        let disabledSubAgent: string[] = [];

        const buildRequestContext = (
          config: Config | null,
          activeProv: ProviderConfig | null
        ): RequestContext => {
          const disabledMain = config?.tools?.disabledMain ?? [];
          disabledSubAgent = config?.tools?.disabledSubAgent ?? [];
          const providerSettings = activeProv
            ? {
                provider: activeProv.provider,
                ...(activeProv.apiKey ? { apiKey: activeProv.apiKey } : {}),
              }
            : {};
          const configuredBaseUrl = activeProv?.baseUrl ?? effectiveBaseUrl;
          const ollamaSearchTarget = findOllamaSearchTarget(config?.providers);
          // Read per request, on the server only. The key never goes into
          // `config.json` (C-048) and never into the page.
          const tavilyKey = tavilyKeyFromEnv();
          const mwmblKey = mwmblKeyFromEnv();
          return {
            yoloMode: config?.yolo ?? false,
            citeSources: config?.citeSources ?? true,
            redactSecrets: config?.redactSecrets ?? true,
            allowedTools: undefined,
            disabledMainTools: disabledMain,
            mcpApprovals: [...mcpApprovalsSet],
            // The session owns the artifacts of the commands this turn runs,
            // so deleting the session can delete them with it.
            ...(activeSessionId === undefined ? {} : { sessionId: activeSessionId }),
            model: model as string,
            numCtx: effectiveNumCtx,
            workingDirectoryScope,
            webSearch: {
              ...providerSettings,
              maxQueries: config?.webSearch?.maxQueries ?? DEFAULT_WEB_SEARCH_MAX_QUERIES,
              resultsPerQuery:
                config?.webSearch?.resultsPerQuery ?? DEFAULT_WEB_SEARCH_RESULTS_PER_QUERY,
              requestTimeoutMs: resolveWebSearchRequestTimeoutMs(
                config?.webSearch?.requestTimeoutMs
              ),
              perPageCharLimit:
                config?.webSearch?.perPageCharLimit ?? DEFAULT_WEB_SEARCH_PER_PAGE_CHAR_LIMIT,
              baseUrl: configuredBaseUrl,
              compactionModel: effectiveCompactionModel,
              compactionLlmRequestContext,
              // The user's search engines and their order. The Ollama key is
              // resolved here, on the server, from the saved providers; it
              // goes to the search tool only and never to the page.
              ...(config?.webSearch?.engineOrder === undefined
                ? {}
                : { engineOrder: config.webSearch.engineOrder }),
              ...(config?.webSearch?.disabledEngines === undefined
                ? {}
                : { disabledEngines: config.webSearch.disabledEngines }),
              ...(ollamaSearchTarget === undefined ? {} : { ollamaSearch: ollamaSearchTarget }),
              ...(tavilyKey === undefined ? {} : { tavilyKey }),
              ...(mwmblKey === undefined ? {} : { mwmblKey }),
            },
            subAgent: {
              ...providerSettings,
              baseUrl: configuredBaseUrl,
              model: model as string,
              numCtx: effectiveNumCtx,
              compactionModel: effectiveCompactionModel,
              compactionLlmRequestContext,
              compactionNumCtx,
              // The sub-agent inherits the parent's redaction setting, so its
              // compaction summaries are redacted exactly like the main
              // session's.
              redactSecrets: config?.redactSecrets ?? true,
              // The COMPACTION model's reasoning effort, not the sub-agent's own
              // (`reasoningEffort` below, inherited from the parent's main
              // model). The sub-agent's own compaction must run at the level the
              // user picked for compaction; 'off' is normalised away when it is
              // forwarded to the pipeline.
              compactionReasoningEffort: turnCompactionReasoningEffort,
              reasoningEffort: turnReasoningEffort,
              tools: TOOLS.filter(
                (tool) =>
                  tool.function.name !== 'run_subagents' &&
                  !disabledSubAgent.includes(tool.function.name)
              ),
              mcpApprovals: [...mcpApprovalsSet],
              approvalRequester: requestSubAgentApproval,
              refreshModels: refreshSubAgentModels,
              applySteerMessages: applySteerToSubAgent,
              onContextLimitDiscovered: adoptDiscoveredContextLimit,
            },
          };
        };

        // Lets a sub-agent apply a pending model switch itself. A
        // `run_subagents` batch parks the main tool-call loop for its whole
        // duration, so without this the swap would not land until the batch
        // finished. `applyPendingModelSwitch` is declared further down; this
        // only dereferences it at call time, from inside the tool loop.
        const refreshSubAgentModels = (): Promise<void> => applyPendingModelSwitch();

        // Splices any steering messages queued for a running sub-agent
        // straight into that sub-agent's own (loop-local) message array.
        // Called at the top of `runSingleAgent`'s loop, same boundary as
        // `refreshSubAgentModels` above. `target: 'main'` entries are left
        // untouched here — they are only ever drained by the main loop,
        // never mid-batch, so a main-targeted steer can never land ahead of
        // this sub-agent's own tool-call/tool-result rows.
        const applySteerToSubAgent = async (
          messages: ChatMessage[],
          agentId: string
        ): Promise<void> => {
          if (activeSessionId === undefined) return;
          for (const steer of drainSteerMessages(activeSessionId, 'subagent', agentId)) {
            messages.push({ role: 'user', content: steer.text });
            sendEvent('status', {
              phase: 'steer_applied',
              steerId: steer.id,
              steerTarget: 'subagent',
              agentId,
            });
          }
        };

        // Phase 2 (sub-agent approval UX): build a closure that lets a
        // sub-agent bubble an approval request up to the main route's
        // SSE stream. The closure captures the SSE `sendEvent` from
        // the outer scope and races the user's response against the
        // parent request's abort signal.
        const requestSubAgentApproval = async (req2: {
          toolName: string;
          risk: 'command' | 'network' | 'file' | 'mcp' | 'other';
          args: unknown;
        }): Promise<{ approved: boolean; grantedTools?: string[] }> => {
          const subRequestId = randomUUID();
          const abortPromise = new Promise<ApprovalDecision>((resolve) => {
            if (req.signal.aborted) {
              resolve({ approved: false });
              return;
            }
            req.signal.addEventListener('abort', () => resolve({ approved: false }), {
              once: true,
            });
          });
          sendEvent('approval_request', {
            requestId: subRequestId,
            toolName: req2.toolName,
            args: req2.args as Record<string, unknown>,
            fromSubAgent: true,
          });
          const decision = await Promise.race([waitForApproval(subRequestId, req2), abortPromise]);
          resolveApproval(subRequestId, { approved: false });
          return decision;
        };

        // Per-request LLM context — passed through every LLM call in
        // this request's scope. Replaces the previous
        // `configureLlmAdapterAndAuth` singleton, which was a single
        // module-level axios instance shared by every concurrent
        // request. Two simultaneous requests with different
        // providers / api keys no longer race on a global.
        // (llmRequestContext is hoisted to the outer scope above
        // so the catch block at 1792 can see it; we just reassign
        // it here from the loaded config.)

        // Hoisted config so the merged-tool-list decision below
        // can read `config.mcpToolSearch` even when loadConfig()
        // throws. The inner try/catch owns the user-config
        // derivation; the outer build path is independent.
        let config: Config | null = null;

        // Model-dependent resolution, factored out of the initial setup so
        // a mid-turn model switch can re-run exactly the same logic against
        // the new model instead of carrying stale verdicts forward.

        /**
         * The saved setting AS IT IS AT THE MOMENT OF USE. At the start of a
         * turn that is the config this turn loaded. At a mid-turn model switch
         * it is the file as saved now, so lowering the setting mid-turn takes
         * effect at the next switch. The request body is never consulted.
         */
        const settingSource = async (fromSavedSetting: boolean): Promise<Config | null> =>
          fromSavedSetting ? await loadConfig().catch(() => null) : config;

        /**
         * The provider whose own `numCtx` applies: the entry in `setting` with
         * the active provider's id, so a provider window edited mid-turn is
         * seen at a switch. Falls back to the copy this turn resolved.
         */
        const providerForSetting = (
          setting: Config | null,
          provider: ProviderConfig | null
        ): ProviderConfig | null =>
          provider
            ? (getNormalizedProviders(setting).find((p) => p.id === provider.id) ?? provider)
            : null;

        /**
         * Resolve the window for the current model: the setting (the provider's
         * own `numCtx`, else the global one) capped by the model's maximum when
         * that is known. This is the one place the window is decided; the page
         * only displays what the status events report. There is no default:
         * a window that is missing is 0, and the preflight refuses the turn.
         */
        const resolveNumCtxForModel = async (
          fromSavedSetting = false,
          settingOverride?: Config | null
        ): Promise<void> => {
          const setting =
            settingOverride === undefined ? await settingSource(fromSavedSetting) : settingOverride;
          const resolution = await resolveNumCtx({
            ctx: llmRequestContext,
            model,
            providerNumCtx: providerForSetting(setting, activeProvider)?.numCtx,
            configNumCtx: setting?.numCtx,
          });
          effectiveNumCtx = resolution.effective ?? 0;
          modelContextLimit = resolution.modelMax;
          if (resolution.probeError !== null) {
            debugLog.diagnostic({
              layer: 'route',
              phase: 'numctx_probe_failed',
              requestId,
              sessionId: parsedSessionId,
              model,
              reason: resolution.probeError,
            });
          }
        };

        /**
         * Determine vision support for the current model so we can strip
         * image attachments when the model does not support them. The
         * async resolver consults a per-(baseUrl, modelName) cache and
         * falls back to provider-specific optimistic defaults — see
         * `src/services/visionCache.ts` for the full resolution order.
         * This is what fixes the silent image-stripping bug for
         * openai-compatible providers (`/v1/models` has no standard
         * `capabilities` field, so the legacy sync heuristic always
         * returned `false` and the adapter stripped the image).
         */
        const resolveVisionForModel = async (): Promise<boolean | undefined> => {
          try {
            let modelInfo;
            try {
              modelInfo = await fetchLlmModelInfo(llmRequestContext, model);
            } catch {
              // Model metadata is best-effort. The cache/default resolver
              // below still provides a safe provider-specific fallback.
            }
            const resolved = await getLlmModelVisionSupportAsync(
              activeProvider?.baseUrl ?? effectiveBaseUrl,
              model,
              activeProvider?.provider ?? 'ollama',
              modelInfo
            );
            return resolved.visionSupported;
          } catch {
            // Best-effort: if both metadata and cache resolution fail,
            // preserve the existing behavior and let the adapter receive
            // any images.
            return undefined;
          }
        };

        /**
         * Resolve per-parameter sampling support for the current model so
         * the openai-compatible adapter can omit fields the upstream
         * rejects (e.g. `temperature` on `openai/gpt-5.6-luna`). Mirrors
         * the vision resolution above: best-effort, cache-aware, default
         * ('supported' for both providers) on failure.
         */
        const resolveSamplingSupportForModel = async (): Promise<
          Awaited<ReturnType<typeof getLlmModelSamplingParamSupportAsync>> | undefined
        > => {
          try {
            const provider = activeProvider?.provider ?? 'ollama';
            const adapter = selectLlmAdapter(provider);
            const probe = adapter.fetchSamplingParamSupport
              ? () =>
                  adapter.fetchSamplingParamSupport!(llmRequestContext, model).then((m) => m ?? {})
              : undefined;
            return await getLlmModelSamplingParamSupportAsync(
              activeProvider?.baseUrl ?? effectiveBaseUrl,
              model,
              provider,
              probe
            );
          } catch {
            // Best-effort: undefined means every param is treated as
            // supported (the adapter's optimistic default).
            return undefined;
          }
        };

        /**
         * Resolve the compaction runtime for the current model. Called
         * again after a switch so auto-compaction, sub-agent compaction,
         * web-content compaction, and title generation all stay on the
         * same selected model/provider semantics.
         *
         * The MODEL and the PROVIDER are chosen together, by the ONE
         * shared resolver (`src/services/compactionSelection.ts`): the
         * conversation's own pin, then the global pair, then the
         * conversation's main model on the main provider. The chat route,
         * the compact route and the title route all call that resolver,
         * so they cannot disagree about which endpoint serves the
         * compaction model.
         *
         * The provider is resolved BY ID ONLY. Passing no model name is
         * intentional: a stale explicit ID must not be recovered by model
         * matching or by resolveProvider's unrelated default provider.
         */
        const resolveCompactionRuntime = async (
          compactionSelection: CompactionSelection,
          fromSavedSetting = false,
          settingOverride?: Config | null
        ): Promise<void> => {
          const setting =
            settingOverride === undefined ? await settingSource(fromSavedSetting) : settingOverride;
          const selection = resolveCompactionSelection({
            config: setting,
            mainModel: model,
            sessionCompaction: compactionSelection,
          });
          effectiveCompactionModel = selection.model;
          if (selection.problem !== null) {
            // The preflight refuses a turn whose compaction provider does
            // not exist, so this only happens when the config changed
            // mid-turn. Fall back to the main context, but SAY SO: a
            // silent fallback is the wrong endpoint that produced the
            // 404s.
            debugLog.diagnostic({
              layer: 'route',
              phase: 'compaction_provider_unresolved',
              requestId,
              sessionId: parsedSessionId,
              model: model as string,
              reason: selection.problem,
            });
          }
          const resolved =
            selection.providerId === null
              ? null
              : resolveProviderRequestContext(setting, selection.providerId, undefined, requestId);
          compactionLlmRequestContext = resolved?.ctx ?? llmRequestContext;

          // The compaction, when it has no provider of its own, runs on the
          // MAIN provider. The preflight refused a turn whose main provider
          // does not serve the compaction model, but the pair is asked again
          // here, because the answer can change: a mid-turn model switch can
          // move the turn onto another provider, and the gate and the
          // runtime read config.json separately, so they can already
          // disagree. A running turn must not die - the switch path's policy
          // is to LOG, not to refuse (C-025) - so this only records the
          // diagnostic.
          if (
            selection.providerId === null &&
            selection.model !== model &&
            activeProvider !== null
          ) {
            const problem = compactionModelServiceProblem(setting, activeProvider, selection.model);
            if (problem !== null) {
              debugLog.diagnostic({
                layer: 'route',
                phase: 'compaction_model_not_served',
                requestId,
                sessionId: parsedSessionId,
                model: model as string,
                provider: activeProvider.id,
                compactionModel: selection.model,
                reason: problem,
              });
            }
          }

          // The compaction model has its own maximum, which can be lower than
          // the main model's. When it is the SAME endpoint and model as the main
          // request the probe is the one the main window just made (the cache
          // and the in-flight probe are shared), so this costs no second call.
          const resolution = await resolveNumCtx({
            ctx: compactionLlmRequestContext,
            model: effectiveCompactionModel,
            providerNumCtx: providerForSetting(setting, resolved?.provider ?? activeProvider)
              ?.numCtx,
            configNumCtx: setting?.numCtx,
          });
          // Missing is 0, which compaction reports as "too small" rather than
          // assuming a window. An explicit compaction provider is preflighted.
          compactionNumCtx = resolution.effective ?? 0;
        };

        try {
          config = await loadConfig();
          // loadConfig() returns null, rather than throwing, when the file is
          // missing or unreadable. Log it here: the catch below only runs when
          // something throws, which a null config does not do.
          if (config === null) {
            debugLog.diagnostic({
              layer: 'route',
              phase: 'config_unavailable',
              requestId,
              sessionId: parsedSessionId,
              model: model as string,
              reason: 'config_null',
            });
          }
          const resolved = resolveProviderRequestContext(config, providerId, model, requestId);
          if (resolved) {
            activeProvider = resolved.provider;
            llmRequestContext = resolved.ctx;
          } else {
            // No provider resolved. The preflight already refuses a turn
            // whose provider id names no configured provider (409), so
            // this is a config that changed between the preflight and
            // here. Say so: the fallback below is the body's own baseUrl
            // WITHOUT the provider's credentials — a degraded call to the
            // right host, not a cross-wire to another provider.
            if (providerId) {
              debugLog.diagnostic({
                layer: 'route',
                phase: 'provider_unresolved',
                requestId,
                sessionId: parsedSessionId,
                model: model as string,
                reason: providerNotConfiguredMessage(providerId),
              });
            }
            llmRequestContext = buildLlmRequestContext({
              baseUrl: effectiveBaseUrl,
              requestId,
            });
          }
          if (config) {
            if (typeof config.yolo === 'boolean') {
              effectiveYolo = config.yolo;
            }
            if (typeof config.promptTimestamps === 'boolean') {
              effectivePromptTimestamps = config.promptTimestamps;
            }
            if (typeof config.citeSources === 'boolean') {
              effectiveCiteSources = config.citeSources;
            }
          }

          // The main window and the compaction window are independent probes:
          // run them together so a slow provider costs one timeout, not two.
          //
          // The GLOBAL compaction pair comes from the saved config, not from
          // the body: the body carries the conversation's own pin only, and
          // the resolver merges the two.
          await Promise.all([resolveNumCtxForModel(), resolveCompactionRuntime(sessionCompaction)]);

          // Compute allowedTools from always-apply skills (best-effort)
          let allowedTools: string[] | undefined;
          try {
            const allSkills = discoverSkills();
            const skillState = loadSkillState();
            const enabledSkills = getEnabledSkills(allSkills, skillState);
            allowedTools = getAllowedToolsFromSkills(enabledSkills.filter((s) => s.alwaysApply));
          } catch {
            // Skills discovery is best-effort; leave allowedTools undefined
          }

          requestContext = buildRequestContext(config, activeProvider);
          requestContext.allowedTools = allowedTools;
        } catch {
          // Config load is best-effort; defaults already apply. The body
          // compaction selection remains authoritative even on this fallback.
          // Logged: the preflight refuses a turn whose config cannot be read,
          // so reaching here means something failed after it.
          debugLog.diagnostic({
            layer: 'route',
            phase: 'config_unavailable',
            requestId,
            sessionId: parsedSessionId,
            model: model as string,
            reason: 'config_load_failed',
          });
          llmRequestContext = buildLlmRequestContext({
            baseUrl: effectiveBaseUrl,
            requestId,
          });
          // The config could not be read, so there is no global compaction
          // pair: only the conversation's own pin applies. The resolver
          // falls back to the conversation's main model on the main
          // provider.
          await resolveCompactionRuntime(sessionCompaction);
          requestContext = buildRequestContext(null, null);
        }
        // Build the merged tool list (static native TOOLS + dynamic MCP
        // tool defs from already-connected servers). Computed once per
        // request — tool additions/removals only take effect on the
        // next request (matches Phase 1's "no hot-reload" decision).
        //
        // Phase 3 (MCP Tool Search): when enabled — either explicitly
        // via `config.mcpToolSearch` or implicitly when the total
        // connected MCP tool count exceeds `MCP_TOOL_SEARCH_THRESHOLD`
        // — the chat route uses the lazy "stub" path. The LLM sees
        // the namespaced names + a short description for every MCP
        // tool (cheap, ~50-80 tokens per tool) and must call
        // `search_mcp_tools` to retrieve the full JSON Schema before
        // invoking. The `mcp_call` tool is still in the merged list
        // unchanged.
        // Type is the union of OllamaTool (native) and ToolDefinition
        // (MCP dynamic) — both shapes are accepted by the LLM adapter.
        type AnyTool = (typeof TOOLS)[number] | ToolDefinition;
        let mergedTools: AnyTool[];
        try {
          // F7(e): ONE eager connect + ONE stub build per turn via the
          // single facade entry point. Previously this called
          // `getMCPToolCount()` and then `getMergedMCPToolDefinitions*()`
          // separately — each eagerly re-connected every server and
          // rebuilt the stub list, i.e. two full connect pipelines per
          // turn. `forceSearch` mirrors `config.mcpToolSearch === true`;
          // otherwise search kicks in above the threshold, exactly as
          // before.
          const { definitions } = await getMCPToolsForRequest({
            searchThreshold: MCP_TOOL_SEARCH_THRESHOLD,
            forceSearch: config?.mcpToolSearch === true,
          });
          mergedTools = [...TOOLS, ...definitions];
        } catch {
          // MCP tool discovery is best-effort: fall back to native tools only.
          mergedTools = [...TOOLS];
        }
        // The user can switch secret redaction off in Settings, so the model is
        // told which it is for this conversation (the standing description only
        // says what can be redacted).
        mergedTools = withRunCommandRedactionState(mergedTools, config?.redactSecrets ?? true);

        // Phase 3.4 (sub-agent MCP tool exposure): swap the
        // sub-agent's `tools` list for the SAME `mergedTools` used
        // by the main agent, minus the tools a sub-agent should
        // never see (recursive `run_subagents` is already guarded
        // inside `runSingleAgent`, and `search_mcp_tools` is a
        // main-agent helper that has no value to a sub-agent which
        // already has the full schemas inline). The user-facing
        // `disabledMain` and `disabledSubAgent` lists still apply
        // — `disabledMain` because anything the user disabled for
        // the main agent should stay disabled for sub-agents
        // unless they explicitly overrode the sub-agent set, and
        // `disabledSubAgent` because the user may have a separate
        // per-sub-agent blocklist. We honour both — a tool listed
        // in EITHER set is removed.
        //
        // The previous implementation only had native tools here,
        // which forced a sub-agent to call `mcp_call` indirectly.
        // Now a sub-agent can call any `mcp__<server>__<tool>`
        // directly the same way the main agent can.
        if (requestContext.subAgent) {
          const disabled = new Set<string>([
            ...(requestContext.disabledMainTools ?? []),
            ...disabledSubAgent,
          ]);
          requestContext.subAgent.tools = mergedTools.filter(
            (tool) =>
              tool.function.name !== 'run_subagents' &&
              tool.function.name !== 'search_mcp_tools' &&
              !disabled.has(tool.function.name)
          );
        }

        autoPruneToolResults = config?.autoPruneToolResults ?? true;
        contextPruningOffered =
          !(requestContext.disabledMainTools ?? []).includes(MANAGE_CONTEXT_TOOL) &&
          mergedTools.some((tool) => tool.function.name === MANAGE_CONTEXT_TOOL);
        contextPruning = new ContextPruning({
          messages: () => currentMessages,
          model: () => model as string,
          usedTokens: () =>
            countMessagesTokens(currentMessages, model as string) +
            countCalibratedTextTokens(JSON.stringify(mergedTools ?? []), model as string),
          record: recordContextEvent,
          identity: () => ({
            sessionId: activeSessionId,
            requestId,
            provider: llmRequestContext.provider,
            windowTokens: effectiveNumCtx,
          }),
          onChange: () => {
            pruneMarksDirty = true;
            // The provider's count describes the history before the change.
            lastAuthoritativeTokens = 0;
          },
        });
        requestContext.contextPruning = contextPruning;
        if (requestContext.subAgent) {
          // A sub-agent's compaction does not know the session it runs for.
          requestContext.subAgent.recordContextEvent = (event) => {
            recordContextEvent({ sessionId: activeSessionId, requestId, ...event });
          };
          requestContext.subAgent.autoPruneToolResults = autoPruneToolResults;
        }

        // The verdicts are stashed on per-request closure variables so the
        // adapter's synchronous payload builder can read them, and so a
        // mid-turn model switch can replace them wholesale.
        let visionSupported: boolean | undefined = await resolveVisionForModel();
        let samplingParamSupport:
          | Awaited<ReturnType<typeof getLlmModelSamplingParamSupportAsync>>
          | undefined = await resolveSamplingSupportForModel();

        // Refresh the system prompt now that yolo and vision support are known.
        const refreshSystemPrompt = (): void => {
          currentMessages[0] = {
            role: 'system',
            content: createSystemPrompt(visionSupported, effectiveYolo, effectiveCiteSources),
          };
        };
        refreshSystemPrompt();

        /**
         * Apply a model switch requested via `/api/chat/switch-model` while
         * this turn was already streaming.
         *
         * Called at the top of each tool-call loop iteration, so the swap
         * lands at a natural boundary rather than interrupting an in-flight
         * LLM call. Everything the new model implies is re-derived here —
         * context cap, vision support, sampling-parameter support, and the
         * compaction runtime — so the rest of the turn never runs on
         * verdicts resolved for the previous model.
         *
         * Sub-agents pick the change up for free: `requestContext.subAgent`
         * is mutated in place, and `subAgentTool` reads `config.model` off
         * that same object on every one of its internal iterations. A
         * `run_subagents` batch that is already mid-flight therefore
         * switches on its next LLM call.
         */
        const applyPendingModelSwitch = async (): Promise<void> => {
          if (activeSessionId === undefined) return;
          // Peek (non-destructive) so the main loop and a mid-flight
          // sub-agent batch both see the same entry; whichever applies
          // it first explicitly acknowledges afterwards.
          const pending = peekModelSwitch(activeSessionId);
          if (!pending) return;

          // The saved setting AS IT IS NOW. The switch is planned AND
          // applied against ONE read of config.json, so the check and the
          // apply can never disagree about which provider serves what.
          const setting = await loadConfig().catch(() => null);

          // The PAIR the switch would form, checked against the same checks
          // a new turn is put through: the main pair through
          // `configProblemFor` and the compaction pair through
          // `compactionProblemFor`. `unknown` from the model index never
          // refuses, and the checks themselves kick the background refresh.
          const plan = planModelSwitch(setting, {
            currentModel: model,
            currentProviderId: activeProvider?.id ?? null,
            model: pending.model,
            providerId: pending.providerId,
            compaction: pending.compaction,
            currentCompaction: sessionCompaction,
          });

          let mainWindow: Promise<void> = Promise.resolve();

          if (!plan.ok) {
            // The switch cannot be honoured, so the WHOLE switch is
            // refused: the turn keeps the model and the provider it already
            // runs on, and the compaction keeps the selection it already
            // has. A half-applied switch - the main model moved but the
            // compaction left behind, or the other way round - is the
            // ambiguity this rule exists to avoid, and a running turn must
            // not die (CONFIRMATIONS C-027).
            //
            // The refusal is ANNOUNCED. `model_switched` is the client's
            // only "the swap landed" signal, so a refusal has to say so in
            // its own voice, with the reason.
            sendEvent('status', {
              phase: 'model_switch_refused',
              reason: plan.problem,
              model,
              compactionModel: effectiveCompactionModel,
            });
            debugLog.diagnostic({
              layer: 'route',
              phase: 'model_switch_refused',
              requestId,
              sessionId: parsedSessionId,
              model: model as string,
              reason: plan.problem,
            });
            // The entry is dropped: the switch has been answered (with a
            // refusal), and leaving it would refuse it again on every
            // tool-call iteration.
            acknowledgeModelSwitch(activeSessionId, pending);
            return;
          }

          // The main pair, applied only when it actually changes. The
          // provider is the one the plan resolved, so the check and the
          // apply cannot disagree about it. A switch that names no provider
          // moves the MODEL, not the endpoint: the turn keeps the provider
          // it already runs on.
          const target = plan.target;
          const providerChanged = target.provider.id !== activeProvider?.id;
          if (target.model !== model || providerChanged) {
            model = target.model;
            activeProvider = target.provider;
            llmRequestContext = buildProviderRequestContext(target.provider, requestId);
            // The window probe runs alongside the vision and sampling probes.
            mainWindow = resolveNumCtxForModel(true, setting);
            visionSupported = await resolveVisionForModel();
            samplingParamSupport = await resolveSamplingSupportForModel();
            refreshSystemPrompt();
          }

          // Always re-resolve the compaction runtime: an explicit switch
          // changes it directly, and a main-model switch changes it too for
          // anyone on "same as main".
          //
          // The GLOBAL half of the compaction pair is not spelled out
          // here: the global compaction model and provider apply as they
          // are saved NOW.
          //
          // The conversation's own compaction selection is ONE value, so a
          // switch replaces it WHOLE. "Same as the main model" is the main
          // model on the MAIN provider - a provider carried over from the
          // previous selection cannot survive it, because there is no
          // provider to carry in that state.
          //
          // The turn keeps the selection it NOW has: a second switch that
          // names no compaction must not fall back to the one the REQUEST
          // carried.
          sessionCompaction = target.compaction;
          await Promise.all([
            mainWindow,
            resolveCompactionRuntime(sessionCompaction, true, setting),
          ]);

          // Mutating in place (rather than rebuilding the context) is what
          // lets an already-running run_subagents batch see the new model.
          // Provider fields are deleted when the new model has no
          // configured provider, so a stale apiKey can't survive the swap.
          const applyProviderSettings = (target: {
            provider?: 'ollama' | 'openai-compatible';
            apiKey?: string;
          }): void => {
            if (!activeProvider) {
              delete target.provider;
              delete target.apiKey;
              return;
            }
            target.provider = activeProvider.provider;
            if (activeProvider.apiKey) {
              target.apiKey = activeProvider.apiKey;
            } else {
              delete target.apiKey;
            }
          };
          const configuredBaseUrl = activeProvider?.baseUrl ?? effectiveBaseUrl;

          requestContext.model = model;
          requestContext.numCtx = effectiveNumCtx;
          applyProviderSettings(requestContext.webSearch);
          requestContext.webSearch.baseUrl = configuredBaseUrl;
          requestContext.webSearch.compactionModel = effectiveCompactionModel;
          requestContext.webSearch.compactionLlmRequestContext = compactionLlmRequestContext;
          if (requestContext.subAgent) {
            applyProviderSettings(requestContext.subAgent);
            requestContext.subAgent.baseUrl = configuredBaseUrl;
            requestContext.subAgent.model = model;
            requestContext.subAgent.numCtx = effectiveNumCtx;
            requestContext.subAgent.compactionModel = effectiveCompactionModel;
            requestContext.subAgent.compactionLlmRequestContext = compactionLlmRequestContext;
            requestContext.subAgent.compactionNumCtx = compactionNumCtx;
          }

          sendEvent('status', {
            phase: 'model_switched',
            model,
            compactionModel: effectiveCompactionModel,
            tokenLimit: effectiveNumCtx,
            modelContextLimit,
          });
          debugLog.diagnostic({
            layer: 'route',
            phase: 'model_switched',
            ...logCtx(activeSessionId),
            model,
            compactionModel: effectiveCompactionModel,
          });
          // Drop the entry now that the new models are wired into the
          // request context. A mid-flight sub-agent batch that peeks the
          // same session on its next iteration will see null and no-op.
          // Pass the exact object we peeked so a fresh request that
          // merged into the entry between peek and now is preserved.
          acknowledgeModelSwitch(activeSessionId, pending);
        };

        // ── Main tool-calling loop ──────────────────────────────────
        // The tool-call turn that is running: the assistant message and the
        // results collected so far. They join `currentMessages` only after
        // the whole batch has run, so `contextUsage` adds them (a later
        // `fetch_url` of the same batch must see the earlier results).
        let inFlightBatch: { assistant: ChatMessage; results: ChatMessage[] } | undefined;

        outer: while (true) {
          inFlightBatch = undefined; // a previous iteration may have thrown mid-batch
          // Pick up any model switch the user requested while this turn was
          // streaming. Done before auto-compaction so compaction also runs
          // on the newly selected models and context size.
          await applyPendingModelSwitch();

          // Pick up any steering messages the user sent to the main agent
          // while this turn was streaming. Also done before auto-compaction:
          // pushing the steering text now makes it the newest real user
          // message in `currentMessages`, so compaction's existing "preserve
          // the latest user message verbatim" anchor (`isSyntheticNudge` /
          // split.ts) protects it automatically — it is genuine user
          // content, not a synthetic nudge, so it is persisted normally
          // (pendingAppends) rather than following the ephemeral-nudge path.
          if (activeSessionId !== undefined) {
            for (const steer of drainSteerMessages(activeSessionId, 'main')) {
              const steerMessage: ChatMessage = { role: 'user', content: steer.text };
              currentMessages.push(steerMessage);
              pendingAppends.push(steerMessage);
              sendEvent('status', {
                phase: 'steer_applied',
                steerId: steer.id,
                steerTarget: 'main',
              });
            }
          }

          // Auto-compact when the history no longer fits alongside the reply.
          //
          // The gate is a RESERVED MARGIN, not a flat percentage: the trigger
          // is `numCtx - reserve` (see computeCompactionTriggerTokens), so the
          // room the model still needs to answer is what decides, rather than
          // how full the window happens to look. A flat 92 % gate left 640
          // tokens on an 8k window — less than one reply.
          if (effectiveNumCtx > 0) {
            // ONE UNIT SYSTEM: both sides of this comparison are in PROVIDER
            // tokens. The authoritative count is the provider's own prompt
            // count (it INCLUDES the tool schemas), and the fallback estimate
            // is our calibrated count of the history PLUS our calibrated
            // estimate of the tool schemas — because the history estimate
            // alone omits them, and an estimate that is missing a few
            // thousand tokens of tool schemas fires the trigger late. The
            // tool schemas are measured with the CALIBRATED counter for the
            // same reason the history is: the raw count is in tokenizer
            // tokens and the window is in provider tokens.
            let tokensUsed =
              lastAuthoritativeTokens > 0
                ? lastAuthoritativeTokens
                : countMessagesTokens(currentMessages, model as string) +
                  countCalibratedTextTokens(JSON.stringify(mergedTools ?? []), model as string);
            // `usagePct` is still computed: it feeds the post-compaction nudge
            // and the status events, which report how full the window is.
            const usagePct = (tokensUsed / effectiveNumCtx) * 100;
            const compactionTriggerTokens = computeCompactionTriggerTokens(effectiveNumCtx);
            // Let tools (fetch_url) ask how much room is left when THEY run,
            // so it re-measures instead of reusing `tokensUsed`. The results
            // of earlier calls in the same batch have NOT joined
            // `currentMessages` yet (they are pushed together after the
            // loop), so the in-flight assistant message and results are added
            // here. `model` and `effectiveNumCtx` are read at call time, so a
            // mid-turn model switch is followed.
            requestContext.contextUsage = () => ({
              windowTokens: effectiveNumCtx,
              usedTokens:
                countMessagesTokens(currentMessages, model as string) +
                countCalibratedTextTokens(JSON.stringify(mergedTools ?? []), model as string) +
                (inFlightBatch
                  ? countInFlightBatchTokens(
                      model as string,
                      inFlightBatch.assistant,
                      inFlightBatch.results
                    )
                  : 0),
            });

            // Only compact when there is enough history for the split logic to
            // produce a non-empty messagesToSummarise. With fewer than 4 messages,
            // the anchor-rescue fallback can return an empty array, which would
            // otherwise trip the too-short guard with a confusing near-zero token
            // estimate (see tools/impl/subAgentTool.ts and services/compact.ts).
            //
            // The failure-streak latch bounds a compaction that keeps throwing:
            // without it the wider trigger window re-fires it on every loop
            // iteration, which never shrinks the history and never finishes the
            // turn.
            const forcedByProvider = compactionForcedByProvider;
            compactionForcedByProvider = false;
            // Safety net before compaction: dropping old tool results may be
            // enough on its own, and costs no model call. Not after a provider
            // refusal, where our estimate has already proved too low.
            if (
              autoPruneToolResults &&
              !forcedByProvider &&
              tokensUsed >= compactionTriggerTokens
            ) {
              const saved = contextPruning.autoStub(tokensUsed, compactionTriggerTokens);
              if (saved > 0) {
                tokensUsed -= saved;
                const flushResult = await flushSessionState();
                if (!flushResult.ok) {
                  throw new Error(`Write failed: ${flushResult.error}`);
                }
              }
            }
            if (
              (forcedByProvider || tokensUsed >= compactionTriggerTokens) &&
              currentMessages.length >= 4 &&
              compactionFailureStreak < MAX_COMPACTION_FAILURES_PER_TURN
            ) {
              sendEvent('status', {
                phase: 'compacting',
                tokensUsed,
                tokenLimit: effectiveNumCtx,
                modelContextLimit,
              });
              let compactFailed = false;
              let compactFailureReason: string | undefined;
              let persistedOk = true;
              let writeError: string | null = null;
              const compactStartedAt = Date.now();
              debugLog.diagnostic({
                layer: 'route',
                phase: 'compaction_start',
                ...logCtx(activeSessionId),
                provider: compactionLlmRequestContext.provider,
                model: effectiveCompactionModel,
                baseUrl: compactionLlmRequestContext.baseUrl,
                messageCount: currentMessages.length,
                numCtx: compactionNumCtx,
                attempt: compactionsSinceLastPrompt + 1,
              });
              try {
                // The compaction runtime was resolved once, after the main
                // request context size was known. This keeps auto-compaction,
                // sub-agent compaction, web content compaction, and title
                // generation on the same selected model/provider semantics.
                const compactResult = await compactHistory({
                  ctx: compactionLlmRequestContext,
                  model: effectiveCompactionModel,
                  messages: currentMessages,
                  numCtx: compactionNumCtx,
                  onProgress: (message: string) => {
                    sendEvent('compact_progress', { message });
                  },
                  signal: req.signal,
                  // The compaction model's own reasoning effort — NOT the main
                  // model's level.
                  reasoningEffort: turnCompactionReasoningEffort,
                  // Live compaction speed for the t/s badge.
                  onTps: (tps: number) => {
                    sendEvent('status', { phase: 'compacting', tps });
                  },
                  // The user's redaction setting: with it OFF the summariser
                  // sees the raw tool arguments and tool results, with it ON
                  // both are redacted.
                  redactSecrets: config?.redactSecrets ?? true,
                  // No `/compact` focus note on the automatic path, and no
                  // borrowed system prompt either: `currentMessages` still has
                  // its `system` row here, so `compactHistory` measures it.
                  //
                  // The files this session touched most recently — recorded by
                  // `recordToolFileTouch` at the single tool dispatch point —
                  // re-attached after the compaction so the model does not
                  // re-read what it was already working on. A few more rows
                  // than the stub shows, so an unreadable file cannot starve
                  // the list. The reader is confined to THIS request's working
                  // directory: `run_command`'s `cd` tracking lives on the
                  // scope, so the containment root has to follow it (a path
                  // outside it is not read, and the stub degrades to its path
                  // list).
                  recentFiles: {
                    rows: loadRecentFiles(activeSessionId, RECENT_FILES_LOAD_LIMIT),
                    root: getAgentWorkingDirectory(requestContext.workingDirectoryScope),
                  },
                });
                // Replace server-side history with the compacted result.
                const preservedSystemMessage = currentMessages[0];
                if (!preservedSystemMessage || preservedSystemMessage.role !== 'system') {
                  throw new Error('Cannot compact: missing system prompt.');
                }
                currentMessages.splice(
                  0,
                  currentMessages.length,
                  preservedSystemMessage,
                  // Notes written before the compaction are stale numbers now.
                  ...stripBudgetNotes(compactResult.newMessages)
                );
                // The compaction worked, so the failure latch is released: the
                // history can grow past the trigger again later in the same
                // turn, and that compaction gets a full budget of attempts.
                compactionFailureStreak = 0;
                // Persist compacted history so the frontend sees the reduced state.
                pendingReplace = [...currentMessages];
                // LLM-only nudge – not sent to the client and not persisted.
                // Carries the cumulative compaction count and current usage so
                // the model can recognise it is repeatedly hitting the context
                // limit and adapt (tighter tool output, different approach).
                // Prefixed with SYNTHETIC_NUDGE_MARKER so the compaction
                // pipeline's latest-user-message anchor never latches onto it.
                compactionsSinceLastPrompt += 1;
                compactionsThisRequest += 1;
                recordContextEvent({
                  event: 'compaction',
                  sessionId: activeSessionId,
                  requestId,
                  model: model as string,
                  windowTokens: effectiveNumCtx,
                  tokensBefore: compactResult.stats.oldTokenCount,
                  tokensAfter: compactResult.stats.newTokenCount,
                });
                const adaptiveDirective = pickCompactionDirective(
                  compactionsSinceLastPrompt,
                  'main'
                );
                currentMessages.push({
                  role: 'user',
                  content:
                    `${SYNTHETIC_NUDGE_MARKER}The conversation history was automatically compacted due to context length. ` +
                    `It has now been compacted ${compactionsSinceLastPrompt} time${compactionsSinceLastPrompt === 1 ? '' : 's'} ` +
                    `since your last message, and context usage is around ${Math.min(100, Math.round(usagePct))}%.` +
                    `${adaptiveDirective}${SYNTHETIC_NUDGE_END}`,
                });
                const flushResult = await flushSessionState();
                if (!flushResult.ok) {
                  persistedOk = false;
                  writeError = flushResult.error;
                }
                // Send the compacted message list to the client AFTER
                // persisting so the client doesn't see a state that
                // might fail to persist.
                sendEvent('compact', {
                  messages: compactResult.newMessages,
                  stats: compactResult.stats,
                  // The MAIN window: a compaction that ran on a separate
                  // provider with a bigger context does not make THIS turn's
                  // history fit here, and this is the number the receipt's
                  // "still over the context window" warning is about.
                  ...(effectiveNumCtx > 0 ? { tokenLimit: effectiveNumCtx } : {}),
                });
                // The authoritative count is stale after a compaction: it
                // measured the history BEFORE the compaction, and it is in the
                // provider's units. Replacing it with a bare estimate of the
                // new history would compare two DIFFERENT quantities — the
                // provider's count included the tool schemas, the estimate
                // does not — so the replacement adds the tool schemas back,
                // in the same calibrated unit as the history estimate. (The
                // tool list is the whole list, not the filtered one the
                // request will carry: an upper bound is the safe direction.)
                lastAuthoritativeTokens =
                  countMessagesTokens(currentMessages, model as string) +
                  countCalibratedTextTokens(JSON.stringify(mergedTools ?? []), model as string);
                if (compactResult.stats.newTokenCount > effectiveNumCtx) {
                  sendEvent('status', {
                    phase: 'compact_overflow',
                    tokensUsed: compactResult.stats.newTokenCount,
                    tokenLimit: effectiveNumCtx,
                    modelContextLimit,
                  });
                }
                debugLog.diagnostic({
                  layer: 'route',
                  phase: 'compaction_end',
                  ...logCtx(activeSessionId),
                  provider: compactionLlmRequestContext.provider,
                  model: effectiveCompactionModel,
                  elapsedMs: Date.now() - compactStartedAt,
                  messageCount: currentMessages.length,
                  oldTokenCount: compactResult.stats.oldTokenCount,
                  newTokenCount: compactResult.stats.newTokenCount,
                  result: 'completed',
                });
              } catch (err) {
                // Non-fatal — log and continue with existing messages. The
                // streak is what stops a broken compaction from re-firing on
                // every remaining iteration of this turn.
                compactFailed = true;
                compactionFailureStreak += 1;
                compactFailureReason =
                  err instanceof Error && err.message.length > 0
                    ? err.message.slice(0, 300)
                    : undefined;
                debugLog.diagnostic({
                  layer: 'route',
                  phase: 'compaction_end',
                  ...logCtx(activeSessionId),
                  provider: compactionLlmRequestContext.provider,
                  model: effectiveCompactionModel,
                  elapsedMs: Date.now() - compactStartedAt,
                  result: req.signal.aborted ? 'client_aborted' : 'failed',
                  error: err,
                  // The logger records only an error's name, code and status.
                  // Without the message a failed compaction cannot be told
                  // apart from a 400, a model that returned nothing usable, or
                  // "failed to reduce history size" (CONFIRMATIONS C-013).
                  ...(err instanceof Error ? { reason: err.message.slice(0, 300) } : {}),
                });
              }
              if (compactFailed) {
                sendEvent('status', {
                  phase: 'compact_failed',
                  tokensUsed,
                  tokenLimit: effectiveNumCtx,
                  modelContextLimit,
                  ...(compactFailureReason === undefined ? {} : { reason: compactFailureReason }),
                });
              }
              if (!persistedOk) {
                // Persisting the compacted history failed. The DB
                // is now out of sync with `currentMessages`; bail
                // out of the entire tool loop so the user can
                // decide whether to retry. The `write_error`
                // event was already emitted by flushSessionState.
                throw new Error(`Write failed: ${writeError ?? 'unknown'}`);
              }
            }
          }

          // Derive the LLM-bound copy of the conversation. The user-typed
          // content stays in `currentMessages` (which is what we persist
          // and what we re-merge on retry); `llmMessages` is a fresh
          // derivative that optionally prepends a `[Sent …]` header on
          // each user-role message when the promptTimestamps toggle is
          // on. The toggle is checked here (not at send-time) so it
          // retroactively affects past messages whose created_at column
          // is already populated.
          const llmMessages: ChatMessage[] = currentMessages.map((message) =>
            maybeInjectPromptTimestamp(message, effectivePromptTimestamps)
          );

          // Signal that we are about to start an LLM call.
          const promptEstimate = countMessagesTokens(llmMessages, model as string);
          sendEvent('status', {
            phase: 'thinking',
            tokensUsed: promptEstimate,
            tokenLimit: effectiveNumCtx,
            modelContextLimit,
            isEstimated: true,
          });

          // -- Call the LLM via the active adapter ------------------
          const params: StreamChatParams = {
            model: model as string,
            messages: llmMessages,
            tools: requestContext.disabledMainTools?.length
              ? mergedTools.filter(
                  (t) => !requestContext.disabledMainTools!.includes(t.function.name)
                )
              : mergedTools,
            numCtx: effectiveNumCtx,
            signal: req.signal,
            timeoutMs: effectiveChatTimeoutMs,
            reasoningEffort: turnReasoningEffort,
          };
          if (visionSupported !== undefined) {
            params.visionSupported = visionSupported;
          }
          if (samplingParamSupport !== undefined) {
            params.samplingParamSupport = samplingParamSupport;
          }

          let content = '';
          let thinking = '';
          // Whether this call's text has special model tokens stripped (the
          // `stripSpecialTokens` setting), read once per call so one reply is
          // never half-stripped. Chunks are NOT filtered for channel labels:
          // Ollama streams one word per chunk, and that rule dropped words.
          const stripTokens = isSpecialTokenStrippingEnabled();
          let toolCalls: ChatMessage['tool_calls'] | undefined;
          // Guard-extracted metrics from this call's terminal chunk (empty
          // until a non-heartbeat terminal chunk arrives). Recorded into
          // turnThroughput after the call completes.
          let finalChunkStats: CleanTurnStats = {};
          // Live t/s meter for this call: rebaselines at the first
          // token-bearing chunk so model load and prompt processing are
          // excluded from the rate, freezes (instead of decaying) while the
          // model streams unobservable tokens such as tool-call arguments,
          // and counts those arguments once they surface. See
          // src/services/tokenThroughput.ts for the shared policy.
          const liveMeter = new LiveThroughputMeter(model as string, TPS_STATUS_MIN_INTERVAL_MS);
          let firstChunkLogged = false;
          // Captured on the chunk with `done: true`. Distinguishes a natural
          // end-of-sequence (`stop`) from a token-cap truncation (`length`)
          // and from server heartbeats (`load` / `unload`). The chat route
          // never previously consulted this field.
          let lastDoneReason: DoneReason | undefined;

          // ── Retry transient LLM errors (503, 502, 504, 429, network) ──
          const MAX_LLM_RETRIES = 3;
          const RETRY_BASE_DELAY_MS = 1000;
          let retryAttempt = 0;
          let firstContent = '';
          let firstThinking = '';

          debugLog.messageArraySummary(
            'pre-LLM: currentMessages',
            currentMessages,
            logCtx(activeSessionId)
          );

          const requestStartedAt = Date.now();
          debugLog.diagnostic({
            layer: 'route',
            phase: 'model_request_start',
            ...logCtx(activeSessionId),
            provider: llmRequestContext.provider,
            model: model as string,
            baseUrl: llmRequestContext.baseUrl,
            messageCount: currentMessages.length,
            toolCallCount: currentMessages.reduce(
              (total, message) => total + (message.tool_calls?.length ?? 0),
              0
            ),
          });

          while (true) {
            try {
              liveMeter.reset();
              finalChunkStats = {};

              firstChunkLogged = false;

              const llmStream = sendLlmChatStream(llmRequestContext, params);

              for await (const chunk of llmStream) {
                if (!firstChunkLogged) {
                  firstChunkLogged = true;
                  debugLog.diagnostic({
                    layer: 'route',
                    phase: 'model_first_chunk',
                    ...logCtx(activeSessionId),
                    provider: llmRequestContext.provider,
                    model: model as string,
                    baseUrl: llmRequestContext.baseUrl,
                    elapsedMs: Date.now() - requestStartedAt,
                  });
                }
                const msg = chunk.message;

                // Stream thinking token chunks (e.g. for deep-thinking models).
                if (msg?.thinking) {
                  const thinkingChunk = maybeStripSpecialTokens(msg.thinking, stripTokens);
                  if (thinkingChunk) {
                    thinking += thinkingChunk;
                    sendEvent('thinking', { content: thinkingChunk });
                    // Count thinking tokens toward live throughput so the TPS
                    // badge stays visible during long reasoning chains.
                    liveMeter.onText(thinkingChunk);
                  }
                }

                // Stream regular content chunks.
                if (msg?.content) {
                  const contentChunk = maybeStripSpecialTokens(msg.content, stripTokens);
                  if (contentChunk) {
                    content += contentChunk;
                    sendEvent('chunk', { content: contentChunk });
                    liveMeter.onText(contentChunk);
                  }
                }

                // Live t/s emission — the meter self-throttles (min interval)
                // and self-gates (only when new tokens arrived, so the rate
                // freezes instead of decaying while tool-call arguments stream
                // invisibly).
                liveMeter.maybeReport((tps) => {
                  sendEvent('status', { phase: 'responding', tps });
                });

                // Capture tool calls from the final (or any) chunk. Their
                // argument JSON is deliberately NOT counted into the live
                // rate — it surfaces retroactively in one chunk with no
                // honest timestamp, and counting it at arrival produced
                // six-figure t/s spikes (tokens over a few-ms window). The
                // authoritative end-of-turn rate covers those tokens.
                if (msg?.tool_calls && msg.tool_calls.length > 0) {
                  toolCalls = msg.tool_calls;
                }

                // Capture authoritative token counts and durations from the
                // final chunk. load/unload heartbeats are terminal chunks
                // with no metrics — they must not zero the captured values,
                // but their done_reason is still recorded (the phantom-
                // assistant guard below depends on it).
                if (chunk.done) {
                  lastDoneReason =
                    typeof chunk.done_reason === 'string' &&
                    VALID_DONE_REASONS.has(chunk.done_reason)
                      ? (chunk.done_reason as DoneReason)
                      : undefined;
                  if (lastDoneReason !== 'load' && lastDoneReason !== 'unload') {
                    finalChunkStats = extractTurnStats(chunk);
                    // Retain previous values when this chunk reports nothing
                    // (defence in depth; the heartbeat check above is the
                    // primary guard).
                    if (finalChunkStats.promptEvalCount !== undefined) {
                      promptEvalCount = finalChunkStats.promptEvalCount;
                    }
                    if (finalChunkStats.evalCount !== undefined) {
                      evalCount = finalChunkStats.evalCount;
                    }
                  }
                }
              }

              debugLog.diagnostic({
                layer: 'route',
                phase: 'model_complete',
                ...logCtx(activeSessionId),
                provider: llmRequestContext.provider,
                model: model as string,
                baseUrl: llmRequestContext.baseUrl,
                elapsedMs: Date.now() - requestStartedAt,
                result: firstChunkLogged ? 'streamed' : 'no_chunks',
              });

              // Record this call's throughput sample into the turn
              // aggregate. The wall-clock window runs from the first
              // token-bearing chunk (load + prompt processing excluded) and
              // is only used when the provider reports no durations.
              turnThroughput.recordCall({
                stats: finalChunkStats,
                wallElapsedMs:
                  liveMeter.firstTokenAt === null ? null : Date.now() - liveMeter.firstTokenAt,
              });

              // Preserve the first successful response for auto-titling
              // across retries in case the subsequent attempt differs.
              if (!firstContent && content.trim()) {
                firstContent = content;
                firstThinking = thinking;
              }

              break; // success — exit retry loop
            } catch (err) {
              debugLog.diagnostic({
                layer: 'route',
                phase: 'error',
                ...logCtx(activeSessionId),
                provider: llmRequestContext.provider,
                model: model as string,
                baseUrl: llmRequestContext.baseUrl,
                attempt: retryAttempt + 1,
                elapsedMs: Date.now() - requestStartedAt,
                error: err,
              });
              // A context-limit 400 that names no number (see
              // classifyContextLimitError): compact the history once and send
              // the turn again. No cap is learned from it, because it names none.
              // NEEDS CLARIFICATION: the phrasing list is in llmContextLimit.ts;
              // only one provider's wording is confirmed so far (CONFIRMATIONS C-005).
              if (!providerLimitRetriedThisTurn) {
                const providerMessage = await getLlmApiErrorMessage(llmRequestContext, err).catch(
                  () => ''
                );
                if (classifyContextLimitError(providerMessage).kind === 'compact-only') {
                  providerLimitRetriedThisTurn = true;
                  compactionForcedByProvider = true;
                  debugLog.diagnostic({
                    layer: 'route',
                    phase: 'context_limit_recovery',
                    ...logCtx(activeSessionId),
                    provider: llmRequestContext.provider,
                    model: model as string,
                    baseUrl: llmRequestContext.baseUrl,
                    messageCount: currentMessages.length,
                    numCtxAfter: effectiveNumCtx,
                    recovery: 'compact_and_retry',
                  });
                  if (content.length > 0 || thinking.length > 0) {
                    sendEvent('clear_assistant', {});
                  }
                  content = '';
                  thinking = '';
                  toolCalls = undefined;
                  promptEvalCount = 0;
                  evalCount = 0;
                  finalChunkStats = {};
                  liveMeter.reset();
                  firstChunkLogged = false;
                  lastDoneReason = undefined;
                  continue outer;
                }
              }
              if (retryAttempt >= MAX_LLM_RETRIES - 1 || !isRetryableError(err)) {
                logger.error(
                  'ollama',
                  `Request failed permanently (attempt ${retryAttempt + 1}/${MAX_LLM_RETRIES})`,
                  { error: err }
                );
                throw err; // propagate to outer catch
              }
              retryAttempt++;

              logger.warn(
                'ollama',
                `Request failed, retrying (attempt ${retryAttempt}/${MAX_LLM_RETRIES})`,
                { error: err }
              );

              sendEvent('status', {
                phase: 'retrying',
                attempt: retryAttempt,
                maxRetries: MAX_LLM_RETRIES,
              });
              sendEvent('clear_assistant', {});

              // Reset accumulators for the fresh attempt
              content = '';
              thinking = '';
              toolCalls = undefined;
              promptEvalCount = 0;
              evalCount = 0;
              finalChunkStats = {};
              liveMeter.reset();
              firstChunkLogged = false;
              lastDoneReason = undefined;

              // Exponential backoff with abort-signal awareness
              const delayMs = RETRY_BASE_DELAY_MS * Math.pow(2, retryAttempt - 1);
              if (req.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, delayMs);
                const onAbort = () => {
                  clearTimeout(timer);
                  resolve();
                };
                req.signal?.addEventListener('abort', onAbort, { once: true });
              });
              if (req.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            }
          }

          // Anchor the token estimate to Ollama's authoritative count so
          // the next loop iteration's auto-compact check is accurate.
          lastAuthoritativeTokens = promptEvalCount + evalCount;

          // ── Calibration sample (the main turn) ──
          //
          // WHY HERE: this is the one request whose PROMPT count the provider
          // reports for exactly the array we sent, so it is the measurement
          // the calibration is built on. The PROMPT count only — the reply's
          // `eval_count` is a DIFFERENT quantity (tokens generated) and
          // adding it would teach the calibration that a request costs more
          // than it does.
          //
          // WHAT IS COMPARED: our RAW count of `llmMessages` (the exact array
          // that was sent — system prompt, the `[Sent …]` prefix and the
          // images included) against the provider's prompt count. The
          // provider's count ALSO carries the tool schemas and its own
          // chat-template framing, and NOTHING is subtracted from it: the
          // old build subtracted our own cl100k estimate of the tool schemas,
          // which could push the ratio below 1 — the direction in which the
          // app believes it has room it does not have. The tool schemas now
          // inflate the numerator instead, so the learned factor is
          // CONSERVATIVE (it over-states what a conversation costs).
          //
          // The class is `chat`: a chatty request pays the provider's
          // per-message framing on every message, and that framing is what
          // makes a chat request bigger than its text. The summariser's and
          // the distiller's requests are one big blob each, and they have
          // their own factors.
          //
          // A request with IMAGES is never sampled: our `IMAGE_TOKEN_ESTIMATE`
          // is a flat guess, not the provider's real image cost, so the ratio
          // would be measuring the wrong thing. The sampler rejects it.
          //
          // Best-effort by design: a calibration that cannot be recorded must
          // never break a turn.
          try {
            recordTokenCalibrationSample({
              model: model as string,
              provider: llmRequestContext.provider ?? 'ollama',
              class: 'chat',
              estimatedTokens: countRawMessagesTokens(llmMessages, model as string),
              authoritativeTokens: promptEvalCount,
              hasImages: llmMessages.some((message) => message.images?.length),
            });
          } catch {
            // Calibration is best-effort: a failure here must not fail the turn.
          }

          // -- Build the assistant message --------------------------
          const assistantMessage = sanitizeChatMessage(
            { role: 'assistant', content },
            { stripTokens }
          );
          if (thinking) {
            assistantMessage.thinking = thinking;
          }
          if (toolCalls && toolCalls.length > 0) {
            assistantMessage.tool_calls = toolCalls;
          }

          // -- Handle tool calls if present -------------------------
          if (toolCalls && toolCalls.length > 0) {
            sendEvent('status', {
              phase: 'tools',
              tokensUsed: promptEvalCount + evalCount,
              tokenLimit: effectiveNumCtx,
              modelContextLimit,
            });

            const tokensUsedSoFar = promptEvalCount + evalCount;
            const toolResults: ChatMessage[] = [];
            inFlightBatch = { assistant: assistantMessage, results: toolResults };

            for (const tc of toolCalls) {
              const toolName = tc.function.name;
              let toolArgs = tc.function.arguments;
              debugLog.toolMessage({
                layer: 'route',
                action: 'push',
                role: 'assistant',
                hasToolCallId: !!tc.id,
                tool_call_id: tc.id,
                precedingAssistantToolCalls: toolCalls.length,
                contentPreview: toolName,
                note: `executing tool "${toolName}" with tc.id=${tc.id}`,
                ...logCtx(activeSessionId),
              });
              if (typeof toolArgs === 'string') {
                try {
                  toolArgs = JSON.parse(toolArgs);
                } catch {
                  /* keep string as-is on parse failure */
                }
              }

              // If toolArgs is still a string after the parse attempt, the LLM
              // produced malformed JSON arguments. Skip this tool call with an
              // error result so the model can correct itself, and so the
              // malformed data never reaches the approval gates or handleToolCall.
              if (typeof toolArgs === 'string') {
                const errorMsg = `[Error: Tool "${toolName}" received malformed JSON arguments that could not be parsed. The model should retry with valid JSON.]`;
                sendEvent('tool_result', {
                  name: toolName,
                  result: errorMsg,
                  duration: 0,
                });
                toolResults.push({ role: 'tool', content: errorMsg, tool_call_id: tc.id });
                continue;
              }

              sendEvent('tool_call', {
                name: toolName,
                arguments: toolArgs,
                toolCallId: tc.id,
              });
              contextPruning?.noteCall(toolName, toolArgs);

              // ── Approval gate for run_command (skipped in YOLO mode) ────
              if (toolName === 'run_command' && !effectiveYolo) {
                const requestId = randomUUID();

                // Race the user decision against an abort signal so the
                // server doesn't hang if the client disconnects. Both
                // branches resolve to an `ApprovalDecision` so the race's
                // result type stays uniform — the abort path returns
                // `{ approved: false }` rather than a bare `false`.
                const abortPromise = new Promise<ApprovalDecision>((resolve) => {
                  if (req.signal.aborted) {
                    resolve({ approved: false });
                    return;
                  }
                  req.signal.addEventListener('abort', () => resolve({ approved: false }), {
                    once: true,
                  });
                });

                sendEvent('approval_request', {
                  requestId,
                  toolName,
                  args: toolArgs,
                });

                const decision = await Promise.race([
                  waitForApproval(requestId, { toolName, risk: 'command', args: toolArgs }),
                  abortPromise,
                ]);

                // Clean up registry entry when the abort path won the race.
                resolveApproval(requestId, { approved: false });

                if (!decision.approved) {
                  const rejectedResult = '[Command rejected by user]';
                  sendEvent('tool_result', {
                    name: toolName,
                    result: rejectedResult,
                    duration: 0,
                  });
                  toolResults.push({ role: 'tool', content: rejectedResult, tool_call_id: tc.id });
                  continue;
                }
              }
              // ────────────────────────────────────────────────────────────

              // ── Approval gate for mcp_call and direct mcp__ namespaced
              // calls (skipped in YOLO mode). ──
              const isDirectNamespacedCall = parseMCPToolName(toolName) !== null;
              if ((toolName === 'mcp_call' || isDirectNamespacedCall) && !effectiveYolo) {
                const requestedServer = isDirectNamespacedCall
                  ? (parseMCPToolName(toolName)?.serverName ??
                    (typeof toolArgs?.server === 'string' ? toolArgs.server : ''))
                  : typeof toolArgs?.server === 'string'
                    ? toolArgs.server
                    : '';
                const requestedTool = isDirectNamespacedCall
                  ? (parseMCPToolName(toolName)?.toolName ??
                    (typeof toolArgs?.tool === 'string' ? toolArgs.tool : ''))
                  : typeof toolArgs?.tool === 'string'
                    ? toolArgs.tool
                    : '';
                const namespacedTarget =
                  requestedServer && requestedTool
                    ? `mcp__${requestedServer}__${requestedTool}`
                    : null;

                // A6 shortcut: already approved in this request.
                if (namespacedTarget && mcpApprovalsSet.has(namespacedTarget)) {
                  // Proceed without re-prompting.
                } else {
                  let autoApproved = false;

                  // A5 shortcut: on the server's autoApprove list. Uses the
                  // shared helper so the route's semantics match the
                  // dispatcher's glob matching exactly.
                  if (requestedServer && requestedTool) {
                    autoApproved = await isAutoApprovedMCPTarget(requestedServer, requestedTool);
                  }

                  if (autoApproved) {
                    // A5: server-config autoApprove — silently allow, no UI gate.
                    if (namespacedTarget) {
                      mcpApprovalsSet.add(namespacedTarget);
                      requestContext.mcpApprovals = [...mcpApprovalsSet];
                    }
                  } else {
                    // Full approval gate: emit approval_request, wait, race against abort.
                    const requestId = randomUUID();

                    const abortPromise = new Promise<ApprovalDecision>((resolve) => {
                      if (req.signal.aborted) {
                        resolve({ approved: false });
                        return;
                      }
                      req.signal.addEventListener('abort', () => resolve({ approved: false }), {
                        once: true,
                      });
                    });

                    sendEvent('approval_request', {
                      requestId,
                      toolName,
                      toolCallName: namespacedTarget ?? 'mcp__unknown__unknown',
                      args: toolArgs ?? {},
                    });

                    const decision = await Promise.race([
                      waitForApproval(requestId, {
                        toolName,
                        risk: 'mcp',
                        args: { server: requestedServer, tool: requestedTool, toolArgs },
                      }),
                      abortPromise,
                    ]);

                    resolveApproval(requestId, { approved: false });

                    if (!decision.approved) {
                      const rejectedResult = '[MCP call rejected by user]';
                      sendEvent('tool_result', {
                        name: toolName,
                        result: rejectedResult,
                        duration: 0,
                      });
                      toolResults.push({
                        role: 'tool',
                        content: rejectedResult,
                        tool_call_id: tc.id,
                      });
                      continue;
                    }

                    // When the user approves, record the call and
                    // any granted pre-authorisations.
                    if (namespacedTarget) {
                      const granted = await filterGrantedMCPTools(decision.grantedTools ?? []);
                      for (const grantedName of granted) {
                        mcpApprovalsSet.add(grantedName);
                      }
                      mcpApprovalsSet.add(namespacedTarget);
                      requestContext.mcpApprovals = [...mcpApprovalsSet];
                    }
                  }
                }
              }
              // ────────────────────────────────────────────────────────────

              const startTime = Date.now();
              if (toolName === 'run_subagents') {
                debugLog.diagnostic({
                  layer: 'route',
                  phase: 'nested_tool_start',
                  ...logCtx(activeSessionId),
                  tool: toolName,
                  toolCallId: tc.id,
                });
              }

              const runCommandProgress = (message: string) => {
                sendEvent('tool_progress', { name: toolName, message: sanitize(message) });
              };

              const shouldSurfaceToolProgress =
                toolName === 'web_search' || toolName === 'fetch_url';
              const webToolOutput: ToolOutputSink = {
                writeLine(message: string): void {
                  sendEvent('tool_progress', {
                    name: toolName,
                    message: sanitize(message),
                  });
                },
                writeInline(_message: string): void {
                  // Ignore inline progress updates in the web UI to avoid
                  // spamming one message with token-by-token churn.
                },
                clearInline(): void {
                  // No-op for the web UI.
                },
              };

              // Subagent output sink: retains the structured agent ID supplied
              // by makeLabeledSink and emits per-agent SSE events so the client
              // can render each agent under the tool call that started it.
              // Output text is kept free of transport/display prefixes. Every
              // line is also accumulated per call, so the traces can be saved
              // on the tool message that answers it.
              //
              // The key an agent's output is filed under. EVERY write for one
              // agent uses this ONE spelling — the agent's own lines
              // (`appendSubagentLine`) and the streamed model text
              // (`writeAgentChunk`) alike — so one agent is ONE bucket and ONE
              // trace. The canonicalisation lives in ONE shared function
              // (`canonicalSubagentId`), because the sub-agent tool applies the
              // SAME rule to the id it hands out: two spellings of the same
              // rule would let an agent's bucket key and the id the client
              // files the trace under drift apart.
              //
              // The call id is in every event: the client files the text under
              // the tool call, so an agent id that comes back in a later call
              // (or a later turn) starts a trace of its own instead of
              // continuing the old one.
              const traceAgentId = (agentId: string): string => canonicalSubagentId(agentId);
              const appendSubagentLine = (
                agentId: string,
                message: string,
                turn?: number,
                options: AgentLineOptions = {}
              ): void => {
                const cleanAgentId = traceAgentId(agentId);
                const text = sanitize(message).trimEnd();
                if (text.trim()) {
                  // A notice step, or a progress line of the tool card
                  // `options.nestedCallId` names. The book resolves the turn
                  // (the line's own, or the agent's latest), and the event
                  // carries THAT turn, the tone and the card, so the page files
                  // the line exactly where the saved trace has it.
                  const filedTurn = subagentTraces.appendLine(
                    tc.id,
                    cleanAgentId,
                    text,
                    turn,
                    options
                  );
                  sendEvent('subagent_output', {
                    toolCallId: tc.id,
                    agentId: cleanAgentId,
                    message: text,
                    turn: filedTurn,
                    ...(options.tone ? { tone: options.tone } : {}),
                    ...(options.nestedCallId === undefined
                      ? {}
                      : { nestedCallId: options.nestedCallId }),
                  });
                }
              };
              const subagentOutputSink: ToolOutputSink = {
                writeLine(message: string): void {
                  appendSubagentLine('__subagent__', message);
                },
                writeAgentLine(
                  agentId: string,
                  message: string,
                  turn?: number,
                  options?: AgentLineOptions
                ): void {
                  appendSubagentLine(agentId, message, turn, options);
                },
                startAgentTool(
                  agentId: string,
                  nestedCallId: string,
                  name: string,
                  args: string,
                  turn?: number
                ): void {
                  // A new card. The arguments are cleaned like a line (ANSI,
                  // carriage returns) so the live card equals the saved one.
                  const cleanAgentId = traceAgentId(agentId);
                  const tool = { nestedCallId, name, arguments: sanitize(args) };
                  const filedTurn = subagentTraces.startTool(tc.id, cleanAgentId, tool, turn);
                  sendEvent('subagent_tool_call', {
                    toolCallId: tc.id,
                    agentId: cleanAgentId,
                    turn: filedTurn,
                    ...tool,
                  });
                },
                finishAgentTool(
                  agentId: string,
                  nestedCallId: string,
                  result: SubagentToolResult
                ): void {
                  // The FULL result goes on the card and in the saved trace
                  // (the owner's decision D5); the page shows part of it until
                  // "Show all" is clicked.
                  const cleanAgentId = traceAgentId(agentId);
                  const cleanResult = { ...result, text: sanitize(result.text) };
                  if (subagentTraces.finishTool(tc.id, cleanAgentId, nestedCallId, cleanResult)) {
                    sendEvent('subagent_tool_result', {
                      toolCallId: tc.id,
                      agentId: cleanAgentId,
                      nestedCallId,
                      result: cleanResult,
                    });
                  }
                },
                writeInline(_message: string): void {},
                clearInline(): void {},
                writeAgentChunk(
                  agentId: string,
                  type: 'thinking' | 'content',
                  text: string,
                  turn?: number
                ): void {
                  if (text) {
                    // The SAME key — and the SAME id in the event — as the
                    // agent's own lines: one agent, one bucket, one trace.
                    const cleanAgentId = traceAgentId(agentId);
                    const filedTurn = subagentTraces.appendChunk(
                      tc.id,
                      cleanAgentId,
                      type,
                      text,
                      turn
                    );
                    sendEvent('subagent_chunk', {
                      toolCallId: tc.id,
                      agentId: cleanAgentId,
                      type,
                      text,
                      turn: filedTurn,
                    });
                  }
                },
                clearAgentContent(agentId: string, dropChars: number, turn?: number): void {
                  // A sub-agent's turn that fails with a transient provider
                  // error is RE-ISSUED, and the chunks the failed attempt
                  // already streamed would then be shown — and persisted —
                  // TWICE. So the failed turn's thinking and text steps are
                  // dropped here (its notices stay). The re-issue gets a turn
                  // number of its own, so the drop never reaches it, and the
                  // EARLIER turns are other numbers too.
                  //
                  // The book is what the saved trace is built from, so the
                  // drop fixes the persisted trace too.
                  if (dropChars <= 0) {
                    return;
                  }
                  const cleanAgentId = traceAgentId(agentId);
                  const dropTurn = turn ?? subagentTraces.latestTurn(tc.id, cleanAgentId);
                  // Nothing changed: no event, so the page is not touched.
                  if (!subagentTraces.dropTurn(tc.id, cleanAgentId, dropTurn)) {
                    return;
                  }
                  // The page drops the SAME turn with the same rule, and drops
                  // the text still waiting in its buffer. Replaying the event
                  // is harmless: the turn is already gone.
                  sendEvent('clear_subagent', {
                    toolCallId: tc.id,
                    agentId: cleanAgentId,
                    dropTurn,
                  });
                },
                markAgentFinal(agentId: string, turn: number): void {
                  // The turn whose text is the agent's report: the page draws
                  // it as the final report and folds the turns before it.
                  const cleanAgentId = traceAgentId(agentId);
                  if (subagentTraces.markFinal(tc.id, cleanAgentId, turn)) {
                    sendEvent('subagent_final', { toolCallId: tc.id, agentId: cleanAgentId, turn });
                  }
                },
                reportTps(tps: number | null): void {
                  sendEvent('status', { phase: 'subagent', tps });
                },
                reportAgentContext(agentId: string, usage: SubagentContextUsage): void {
                  // Live-only: shown in the agent's trace header, not kept
                  // in the trace book, so it is not saved.
                  sendEvent('subagent_context', {
                    toolCallId: tc.id,
                    agentId: traceAgentId(agentId),
                    usedTokens: usage.usedTokens,
                    windowTokens: usage.windowTokens,
                    compactAtTokens: usage.compactAtTokens,
                  });
                },
              };

              // Null sink for tools that don't need web output
              const nullOutputSink: ToolOutputSink = {
                writeLine(): void {},
                writeInline(): void {},
                clearInline(): void {},
              };

              // Execute the tool via the registry. Wrap each call so an
              // exception never leaves a tool_call_id without a matching
              // tool response, which would break the OpenAI message ordering
              // contract on the next turn.
              let result: { content: string; images?: string[] };
              try {
                result = shouldSurfaceToolProgress
                  ? await handleToolCall(
                      toolName,
                      toolArgs,
                      undefined,
                      webToolOutput,
                      requestContext,
                      req.signal
                    )
                  : toolName === 'run_subagents'
                    ? await handleToolCall(
                        toolName,
                        toolArgs,
                        undefined,
                        subagentOutputSink,
                        requestContext,
                        req.signal
                      )
                    : toolName === 'run_command'
                      ? await handleToolCall(
                          toolName,
                          toolArgs,
                          runCommandProgress,
                          nullOutputSink,
                          requestContext,
                          req.signal
                        )
                      : await handleToolCall(
                          toolName,
                          toolArgs,
                          undefined,
                          nullOutputSink,
                          requestContext,
                          req.signal
                        );
              } catch (err) {
                const errorContent = err instanceof Error ? err.message : String(err);
                result = { content: `[Tool error: ${errorContent}]` };
                sendEvent('tool_progress', {
                  name: toolName,
                  message: sanitize(errorContent),
                });
              }

              const duration = Date.now() - startTime;
              if (toolName === 'run_subagents') {
                debugLog.diagnostic({
                  layer: 'route',
                  phase: 'nested_tool_end',
                  ...logCtx(activeSessionId),
                  tool: toolName,
                  toolCallId: tc.id,
                  elapsedMs: duration,
                  result: 'completed',
                });
              }

              sendEvent('tool_result', {
                name: toolName,
                result: result.content,
                duration,
                toolCallId: tc.id,
              });

              const toolMessage: ChatMessage = {
                role: 'tool',
                content: result.content,
                tool_call_id: tc.id,
              };
              if (result.images && result.images.length > 0) {
                toolMessage.images = result.images;
              }
              // What this call's sub-agents printed rides on the message that
              // answers the call (empty for every other tool).
              const callTraces = subagentTraces.take(tc.id);
              if (callTraces.length > 0) {
                toolMessage.subagentTraces = callTraces;
              }
              toolResults.push(toolMessage);
              debugLog.toolMessage({
                layer: 'route',
                action: 'push',
                role: 'tool',
                hasToolCallId: !!toolMessage.tool_call_id,
                tool_call_id: toolMessage.tool_call_id ?? null,
                contentPreview: toolMessage.content,
                contentLength: toolMessage.content.length,
                note: `tool result for "${toolName}" (tc.id=${tc.id})`,
                ...logCtx(activeSessionId),
              });
            }

            // The assistant message with tool_calls and every tool response
            // are pushed together as an atomic block. No user message can be
            // inserted between them, satisfying the OpenAI message-ordering
            // contract.
            // If any path failed to collect a result, synthesize an error
            // response for the missing tool_call_id.
            const respondedToolIds = new Set(toolResults.map((m) => m.tool_call_id));
            for (const tc of toolCalls) {
              if (!respondedToolIds.has(tc.id)) {
                toolResults.push({
                  role: 'tool',
                  content: '[Tool response missing: the tool call did not produce a result.]',
                  tool_call_id: tc.id,
                });
                debugLog.toolMessage({
                  layer: 'route',
                  action: 'synthesize',
                  role: 'tool',
                  hasToolCallId: true,
                  tool_call_id: tc.id,
                  contentPreview:
                    '[Tool response missing: the tool call did not produce a result.]',
                  note: 'synthetic missing response created in tool execution loop',
                  ...logCtx(activeSessionId),
                });
              }
            }

            // Budget note: room left before compaction, on the last tool result.
            // It rides on the in-memory message only (LLM-only; see
            // services/budgetNote.ts), so the copy saved to the database below
            // is the same object but the history writer saves named columns.
            toolCallsThisRequest += toolCalls.length;
            if (effectiveNumCtx > 0) {
              const budgetUsedTokens =
                lastAuthoritativeTokens > 0
                  ? lastAuthoritativeTokens + countMessagesTokens(toolResults, model as string)
                  : countMessagesTokens(
                      [...currentMessages, assistantMessage, ...toolResults],
                      model as string
                    ) +
                    countCalibratedTextTokens(JSON.stringify(mergedTools ?? []), model as string);
              attachBudgetNote(
                toolResults,
                formatBudgetNote({
                  triggerTokens: computeCompactionTriggerTokens(effectiveNumCtx),
                  usedTokens: budgetUsedTokens,
                  compactions: compactionsSinceLastPrompt,
                  toolCalls: toolCallsThisRequest,
                  elapsedMs: Date.now() - budgetRunStartedAt,
                  canDelegate:
                    !(requestContext.disabledMainTools ?? []).includes('run_subagents') &&
                    (mergedTools ?? []).some((tool) => tool.function.name === 'run_subagents'),
                  // Measured only when the note would show it: it tokenises
                  // the whole history.
                  reclaimableTokens:
                    contextPruningOffered &&
                    budgetUsedTokens >=
                      computeCompactionTriggerTokens(effectiveNumCtx) *
                        BUDGET_NOTE_RECLAIM_FROM_RATIO
                      ? (contextPruning?.reclaimable() ?? 0)
                      : 0,
                })
              );
            }

            currentMessages.push(assistantMessage, ...toolResults);
            inFlightBatch = undefined; // the batch is part of the history now
            pendingAppends.push(assistantMessage, ...toolResults);
            // A tool-call turn is productive regardless of its text.
            emptyResponseRecovery.reset();
            debugLog.messageArraySummary(
              'tool-loop: after push',
              currentMessages,
              logCtx(activeSessionId)
            );

            // Tool results are appended to `currentMessages` AFTER the
            // authoritative anchor was set from the LLM response, so the
            // anchor is now stale (it only reflects the request that
            // produced these tool calls, not the messages we're about to
            // send back). Invalidate it so the next loop iteration does
            // a fresh `countMessagesTokens` recount — this is the
            // auto-compact gate, and trusting the stale anchor would let
            // a large tool result push us past the compaction trigger
            // without triggering compaction.
            lastAuthoritativeTokens = 0;

            // Signal we are switching back to the LLM with tool results.
            sendEvent('status', {
              phase: 'responding',
              tokensUsed: tokensUsedSoFar,
              tokenLimit: effectiveNumCtx,
              modelContextLimit,
            });

            // Persist tool results so the frontend can load them if user switches away.
            const flushResult = await flushSessionState();
            if (!flushResult.ok) {
              // Bail out of the outer tool loop; the catch handler
              // at the bottom of this block will emit an `error`
              // event and close the stream.
              throw new Error(`Write failed: ${flushResult.error}`);
            }

            // Continue the loop so the LLM can process the tool results.
            continue outer;
          }

          // -- No tool calls – this is a plain assistant message ----
          // A terminal chunk with `done_reason` "load"/"unload" is a server
          // heartbeat (e.g. Ollama loading/unloading the model), not a real
          // turn, and carries no content. It must be skipped BEFORE we push an
          // (empty) assistant message: otherwise the empty-response recovery
          // below mistakes it for a silent model and injects a phantom empty
          // assistant turn plus a fake "Your last response was empty" user
          // nudge into the persisted history.
          if (lastDoneReason === 'load' || lastDoneReason === 'unload') {
            logger.warn('chat', `Ignoring terminal chunk with done_reason=${lastDoneReason}`);
            continue outer;
          }

          // -- Mermaid validation gate -----------------------------------
          // A ```mermaid fence the client cannot draw turns into an "Unable
          // to render diagram" panel, so reject such a response and hand the
          // parse errors back to the model instead of displaying it.
          //
          // This MUST stay above both pushes below. A no-tool-call final
          // response is persisted only via `pendingAppends` (flushed by
          // `flushSessionState`), so not pushing it is what keeps the
          // rejected draft out of SQLite entirely — it exists only in the
          // in-memory `currentMessages` as context for the retry. Moving this
          // block after those two lines would silently persist rejected
          // responses and show them again on reload.
          //
          // Guards, in order:
          //  - `lastDoneReason !== 'length'`: a response cut off mid-fence is
          //    incomplete, not invalid — retrying it would produce a fence
          //    that renders.
          //  - `hasMeaningfulAssistantContent`: a genuinely empty reply must
          //    fall through to the empty-response recovery below, unchanged.
          //  - `mayContainMermaidFence`: cheap string test, so ordinary turns
          //    never pay mermaid's (one-time, ~3s) jsdom cold start.
          //  - `mermaidRecovery.shouldRecover()`: false once the cap is hit,
          //    which accepts the response as-is and lets the client's own
          //    error panel render — the give-up fallback needs no new UI.
          if (
            lastDoneReason !== 'length' &&
            hasMeaningfulAssistantContent(assistantMessage) &&
            mayContainMermaidFence(content) &&
            mermaidRecovery.shouldRecover()
          ) {
            const fenceErrors = await validateMermaidFences(content);

            if (fenceErrors.length > 0) {
              mermaidRecovery.recordAttempt();
              currentMessages.push(assistantMessage, buildMermaidRecoveryNudge(fenceErrors));
              // The fix-up nudge goes into `currentMessages` ONLY — never
              // `pendingAppends` — so the LLM sees it on the next inference
              // without it being persisted and re-injected as a stale
              // directive on a later turn. The marker prefix keeps compaction
              // from anchoring on it.
              //
              // No title bookkeeping is needed here: `firstContent` is
              // declared inside the `outer:` loop, so the retry recaptures it
              // from whichever response is finally accepted.
              lastAuthoritativeTokens = 0;

              sendEvent('status', {
                phase: 'mermaid_retry',
                attempt: mermaidRecovery.attemptsUsed,
                maxRetries: MAX_MERMAID_RECOVERY_ATTEMPTS,
              });
              // Drop the broken response the client has already streamed.
              // `clear_assistant` maps to REMOVE_LAST_ASSISTANT client-side;
              // the status event above exists because this event carries no
              // ack, so the UI can show what is happening meanwhile.
              sendEvent('clear_assistant', {});

              const mermaidFlush = await flushSessionState();
              if (!mermaidFlush.ok) {
                throw new Error(`Write failed: ${mermaidFlush.error}`);
              }

              continue outer;
            }

            // Every fence parsed — accept the response.
            mermaidRecovery.reset();
          }

          currentMessages.push(assistantMessage);
          pendingAppends.push(assistantMessage);

          if (hasMeaningfulAssistantContent(assistantMessage)) {
            emptyResponseRecovery.reset();
          } else if (emptyResponseRecovery.shouldRecover()) {
            emptyResponseRecovery.recordAttempt();
            // The nudge names the tools this turn actually sent (the same
            // array the request carries), so the next call is inside the
            // request's tool list — a call whose name is not in that list
            // never runs, and a model that cannot see the names invents one.
            const recoveryMessage: ChatMessage = buildEmptyResponseRecoveryNudge(
              params.tools.map((tool) => tool.function.name)
            );
            currentMessages.push(recoveryMessage);
            // Note: the recovery nudge is intentionally NOT pushed to
            // `pendingAppends`. The post-compaction nudge (above) follows
            // the same pattern - `currentMessages` only - so the in-memory
            // LLM context observes the nudge on the next inference without
            // it being persisted to the DB. Persisting it caused the row to
            // be loaded back on the next turn and re-injected into the new
            // turn's LLM context, where the LLM would echo or react to a
            // stale "your last response was empty" directive from a prior
            // turn. The marker prefix on `recoveryMessage` still causes
            // `findLatestUserMessageIndex` to skip it during compaction
            // because the row remains in `currentMessages` at compaction
            // time; only DB persistence is suppressed.

            // The recovery nudge is appended to `currentMessages` after the
            // authoritative token anchor was set from the LLM response. Keep
            // the token accounting uniform across all message mutations by
            // invalidating the anchor so the next loop iteration performs a
            // fresh recount instead of trusting a stale cached value.
            lastAuthoritativeTokens = 0;

            continue;
          }

          // -- No tool calls – this is the final response -----------
          // Inspect the terminal chunk's `done_reason` to distinguish a
          // natural end-of-sequence from a token-cap truncation.
          if (lastDoneReason === 'length') {
            // Response was cut off by num_predict. Surface this to
            // the client so the UI can display a truncation hint
            // (when one is implemented) and so the Prompt-loop
            // feature can tailor its continuation nudge.
            sendEvent('status', {
              phase: 'truncated',
              tokensUsed: promptEvalCount + evalCount,
              tokenLimit: effectiveNumCtx,
              modelContextLimit,
            });
          }

          // -- Prompt-loop completeness check ────────────────────────
          // When prompt-loop mode is active and the model produced a
          // non-truncated final response, ask the judge whether the
          // original user request was really satisfied. If not,
          // inject a continuation nudge and re-enter the outer LLM
          // loop. Capped at effectiveMaxPromptLoopIterations (0 = unlimited).
          if (effectiveCompletionMode === 'prompt-loop' && originalUserRequest && content.trim()) {
            const cap =
              effectiveMaxPromptLoopIterations === 0 ? Infinity : effectiveMaxPromptLoopIterations;
            const HARD_CEILING = 20;
            const effectiveCap = Math.min(cap, HARD_CEILING);
            logger.info('chat', 'Prompt-loop active', {
              cap: cap === Infinity ? '∞' : cap,
              effectiveCap,
              doneReason: lastDoneReason ?? 'undefined',
            });
            while (promptLoopIterations < effectiveCap) {
              promptLoopIterations++;
              sendEvent('status', {
                phase: 'completeness-check',
                iteration: promptLoopIterations,
                maxIterations: effectiveMaxPromptLoopIterations,
                tokensUsed: promptEvalCount + evalCount,
                tokenLimit: effectiveNumCtx,
                modelContextLimit,
              });

              // Build trace: all messages between the original user request
              // and the final assistant response — tool calls, thinking,
              // and tool results that the judge currently cannot see.
              //
              // For a resumed session where the user re-asks the same
              // question ("fix the bug" today vs yesterday), the same
              // user request may appear multiple times in `currentMessages`.
              // We anchor on the LAST occurrence so we don't pull in
              // tool-call history from a previous turn.
              const lastUserIndex = (() => {
                for (let i = currentMessages.length - 1; i >= 0; i--) {
                  const m = currentMessages[i];
                  if (m && m.role === 'user' && m.content === originalUserRequest) {
                    return i;
                  }
                }
                return -1;
              })();
              const traceMessages: ChatMessage[] = [];
              if (lastUserIndex >= 0) {
                for (let i = lastUserIndex + 1; i < currentMessages.length; i++) {
                  const msg = currentMessages[i];
                  if (!msg) continue;
                  // Stop before the final assistant response — that's
                  // already passed as `content` to the judge.
                  if (msg.role === 'assistant' && !msg.tool_calls?.length) {
                    const msgContent = (msg.content ?? '').trim();
                    if (msgContent === content.trim() && msgContent.length > 0) {
                      break;
                    }
                  }
                  traceMessages.push(msg);
                }
              }

              const { satisfied, feedback } = await checkCompleteness(
                llmRequestContext,
                model as string,
                effectiveNumCtx,
                turnReasoningEffort,
                originalUserRequest,
                content,
                traceMessages,
                req.signal
              );

              if (satisfied) {
                logger.info('chat', 'Prompt-loop: satisfied', { iterations: promptLoopIterations });
                break;
              }

              // Not satisfied — inject a continuation nudge and
              // re-enter the outer streaming loop.
              logger.info('chat', 'Prompt-loop: not satisfied, injecting nudge', {
                iteration: promptLoopIterations,
              });
              const nudgeLines = [
                `${SYNTHETIC_NUDGE_MARKER}Continue working on my original request. It is not yet complete.`,
              ];
              if (feedback) {
                nudgeLines.push(
                  '',
                  `The completeness reviewer noted these specific deficiencies:`,
                  feedback
                );
              }
              nudgeLines.push(
                '',
                `Original request: ${originalUserRequest}`,
                SYNTHETIC_NUDGE_END.trim()
              );
              const nudgeText = nudgeLines.join('\n');
              currentMessages.push({
                role: 'user',
                content: nudgeText,
              });
              // Nudge is LLM-only — keep it out of the persisted history
              // so it does not appear as a phantom user message on reload.
              // Nudge messages added to history — reset the
              // authoritative token anchor so the next iteration
              // uses the fallback estimator for auto-compaction.
              lastAuthoritativeTokens = 0;
              const flushResult = await flushSessionState();
              if (!flushResult.ok) {
                // Bail out of the outer tool loop; the catch
                // handler at the bottom of this block will
                // emit an `error` event and close the stream.
                throw new Error(`Write failed: ${flushResult.error}`);
              }
              continue outer;
            }
          }

          finalContent = content;
          finalThinking = thinking;

          // Rename the session from the placeholder to a content-derived title,
          // but only if the user hasn't already renamed it (e.g. via /title).
          const currentSessionId = activeSessionId!;
          const currentName = getSessionName(currentSessionId);
          if (
            currentName === null ||
            currentName === undefined ||
            currentName === DEFAULT_SESSION_NAME
          ) {
            const titleContent = firstContent || content;
            const titleThinking = firstThinking || thinking;
            const titleText = titleThinking ? `${titleContent}\n${titleThinking}` : titleContent;
            renameSession(
              currentSessionId,
              generateFallbackTitle(sanitizeContentForTitle(titleText))
            );

            // Fire-and-forget background task to generate a proper LLM-based title.
            // The fallback title is already set above, so this is purely an upgrade.
            // The title runs the COMPACTION model, so it uses that model's level —
            // the same one the `/title` command uses.
            generateSessionTitle(
              compactionLlmRequestContext,
              effectiveCompactionModel,
              currentMessages,
              compactionNumCtx,
              undefined, // no onProgress (SSE stream is closing)
              turnCompactionReasoningEffort
            )
              .then((title) => enqueueSessionRename(currentSessionId, title))
              .catch(() => {
                // Background title generation failed — the fallback title is already set.
                // Silently ignore — the user can still use /title manually.
              });
          }

          // Persist final state (append any remaining server-generated
          // messages to the latest DB state).
          //
          // The context-window breakdown is measured just before the final
          // flush (so the session row carries it for reloads) while every
          // ingredient the request actually sent is still in scope: the
          // system message in `currentMessages[0]`, the conversation, and
          // the merged tool list. Measured with the same calibrated counters
          // the auto-compaction gate uses; `promptEvalCount` is the
          // provider's own count and is what the rows reconcile against.
          if (effectiveNumCtx > 0) {
            try {
              const firstMessage = currentMessages[0];
              const systemPrompt =
                firstMessage?.role === 'system' ? (firstMessage.content ?? '') : '';
              // Tools the user disabled for the main agent are filtered out of
              // the request (`disabledMainTools`), so they must not be counted
              // here either; the on-demand endpoint filters the same way.
              const disabledMain = requestContext.disabledMainTools ?? [];
              const toolsForBreakdown =
                disabledMain.length > 0
                  ? (mergedTools ?? []).filter((tool) => !disabledMain.includes(tool.function.name))
                  : (mergedTools ?? []);
              turnContextBreakdown = computeTurnContextBreakdown({
                model: model as string,
                systemPrompt,
                // The provider's prompt count excludes the reply it just wrote.
                conversationMessages: messagesSentInLastCall(
                  currentMessages.filter((m) => m.role !== 'system'),
                  assistantMessage
                ),
                tools: toolsForBreakdown,
                limitTokens: effectiveNumCtx,
                usedTokens: promptEvalCount,
              });
            } catch (err) {
              // The meter is informational: a measurement failure must never
              // end a turn that otherwise completed.
              debugLog.diagnostic({
                layer: 'route',
                phase: 'context_breakdown_failed',
                ...logCtx(activeSessionId),
                model: model as string,
                error: err,
              });
              turnContextBreakdown = null;
            }
          }
          salvageSteerMessages();
          recordTurnEnd('completed');
          const flushResult = await flushSessionState();
          if (!flushResult.ok) {
            // Bail out of the outer tool loop; the catch handler
            // at the bottom of this block will emit an `error`
            // event and close the stream. Do NOT send `done` —
            // the client must see the failure so it does not
            // treat this turn as a successful final response.
            throw new Error(`Write failed: ${flushResult.error}`);
          }

          const totalTokens = promptEvalCount + evalCount;

          // Turn-level tokens-per-second from the aggregator: authoritative
          // sum(evalCount)/sum(evalDuration) when the provider reports
          // durations (Ollama), sum/sum wall-clock fallback (tagged estimated
          // via evalTpsEstimated) otherwise. Fields are always present —
          // null means "unknown this turn" so the client clears any stale
          // previous-turn value instead of redisplaying it.
          const tpsSnapshot = turnThroughput.snapshot();

          sendEvent('done', {
            content: finalContent,
            thinking: finalThinking,
            sessionId: currentSessionId,
            tokenStats: {
              promptEvalCount,
              evalCount,
              totalTokens,
              tokenLimit: effectiveNumCtx,
              modelContextLimit,
              // The reconciled breakdown for the popover; null when no window
              // was resolved this turn (the popover shows its degraded state).
              contextBreakdown: turnContextBreakdown,
              promptTps: tpsSnapshot.promptTps,
              evalTps: tpsSnapshot.evalTps,
              // Always sent, so the client's merge cannot keep a previous
              // turn's "estimated" tag on a rate that was measured.
              evalTpsEstimated: tpsSnapshot.evalTpsEstimated,
            },
            doneReason: lastDoneReason && lastDoneReason !== 'unknown' ? lastDoneReason : 'stop',
          });

          controller.close();
          return;
        }
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          // Save whatever we have so far before closing. An interrupted
          // run_subagents batch returns normally with an "interrupted" result
          // (the tool catches the abort), so its traces are already on that
          // tool message. A batch that never got that far is discarded with
          // the rest of the unpushed assistant-plus-tools block.
          salvageSteerMessages();
          recordTurnEnd('aborted');
          if (activeSessionId !== undefined && sessionExists(activeSessionId)) {
            await flushSessionState().catch((err_) => {
              logger.error('chat', 'Abort flush failed', { error: err_ });
            });
          }
          try {
            controller.close();
          } catch {
            /* ignore */
          }
          return;
        }

        recordTurnEnd('failed');
        const message = await getLlmApiErrorMessage(llmRequestContext, err);
        // Use the actual provider for the log tag — previously this was
        // hard-coded to 'ollama' which silently misattributed every
        // OpenAI-compatible 400 (and any non-Ollama error) to the Ollama
        // adapter in logs.
        const errorLogTag = llmRequestContext.provider ?? 'ollama';
        logger.error(errorLogTag, message, { error: err, requestId });

        // Parse the model's actual context limit from 400 error responses.
        // OpenAI-compatible providers don't expose context window via
        // /v1/models, but the 400 error message contains it. The cap
        // is folded back into the resolver's cache so the next turn
        // uses the correct value without another 400; the SSE stream
        // is notified via the existing `status` channel so the client
        // can update its in-memory display.
        const discoveredLimit = parseContextLimitFromError(message);
        if (discoveredLimit !== null) {
          adoptDiscoveredContextLimit(discoveredLimit);
        }

        // Parse the error message for a "vision not supported" signal.
        // When matched, record the (baseUrl, model) as non-vision in
        // the vision cache and notify the client so the ChatInput
        // warning UI can update for future image attachments in this
        // session. See `src/services/visionCache.ts` and
        // `parseVisionUnsupportedFromError` in
        // `src/services/llmContextLimit.ts` for the matcher details.
        const visionNotSupported = parseVisionUnsupportedFromError(message);
        if (visionNotSupported) {
          recordDiscoveredNonVision(
            activeProvider?.baseUrl ?? effectiveBaseUrl,
            model as string,
            activeProvider?.provider ?? 'ollama'
          );
          try {
            sendEvent('status', { phase: 'vision_unsupported' });
          } catch {
            // Controller may already be closed – ignore.
          }
        }

        // Parse the error message for an "unsupported sampling parameter"
        // signal. When matched, record the verdict in the sampling-params
        // cache so the next turn omits the field, and notify the client
        // via the SSE `status` channel so the UI can surface an
        // indicator. The matcher returns the upstream's param name
        // verbatim; we map it onto the standard sampling-param registry
        // before recording. See `parseUnsupportedParamFromError` in
        // `src/services/llmContextLimit.ts` and
        // `recordDiscoveredUnsupportedParam` in
        // `src/services/samplingParamsCache.ts`.
        const unsupportedParam = parseUnsupportedParamFromError(message);
        if (unsupportedParam && isKnownSamplingParam(unsupportedParam)) {
          const param = unsupportedParam as SamplingParamName;
          recordDiscoveredUnsupportedParam(
            activeProvider?.baseUrl ?? effectiveBaseUrl,
            model as string,
            param,
            activeProvider?.provider ?? 'ollama'
          );
          try {
            sendEvent('status', { phase: 'sampling_param_unsupported', param });
          } catch {
            // Controller may already be closed – ignore.
          }
        }

        try {
          sendEvent('error', { message });
        } catch {
          // Controller may already be closed – ignore.
        }
      } finally {
        debugLog.diagnostic({
          layer: 'route',
          phase: 'cleanup',
          ...logCtx(activeSessionId),
          result: req.signal.aborted ? 'aborted' : 'closed',
        });
        if (activeSessionId !== undefined) {
          unregisterActiveTurn(activeSessionId, requestId);
        }
        stopKeepalive();
        try {
          controller.close();
        } catch {
          // Already closed – ignore.
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': SSE_CONTENT_TYPE,
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      // The id of this turn, so the client can correlate its own logs with
      // the server's without reading the first frame.
      'X-Stream-Id': requestId,
    },
  });
}
