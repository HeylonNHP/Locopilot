/**
 * Command pattern registry for Locopilot tool handlers.
 *
 * Each tool is represented as an IToolCommand object that encapsulates its
 * argument validation and execution logic. The handleToolCall dispatcher in
 * tools.ts resolves the appropriate command from this registry rather than
 * using a monolithic switch statement.
 *
 * All per-request configuration (yolo mode, web search settings, sub-agent
 * config) is carried through a RequestContext object rather than global
 * mutable state, so multiple HTTP requests can be served concurrently.
 */

import { promises as fsp } from 'node:fs';
import path from 'node:path';

import type { ContextPruning } from '@/services/contextPruningController';
import type { ChatMessage, LlmRequestContext, ToolDefinition } from '@/services/llm';
import type { ReasoningEffort } from '@/types/chatConfig';
import type { ContextEvent } from '@/types/contextPruning';

import { normalizeSkillName, validateSkillName } from '@/app/lib/skillName';
import {
  DEFAULT_WEB_SEARCH_PER_PAGE_CHAR_LIMIT,
  DEFAULT_WEB_SEARCH_REQUEST_TIMEOUT_MS,
} from '@/constants';

import type { WorkingDirectoryScope } from './workingDirectory';

import { withUnknownArgumentNote } from './argumentCheck';
import {
  MAX_TIMEOUT_MS,
  MAX_TIMEOUT_SECONDS,
  parsePositiveInteger,
  parsePositiveTimeoutMs,
  parsePositiveTimeoutMsFromMs,
  parseQueriesInput,
} from './commandHelpers';
import {
  type FetchImageResult,
  FetchImageTool,
  type FetchImageToolArgs,
} from './impl/fetchImageTool';
import { FetchUrlTool, type FetchUrlToolArgs } from './impl/fetchUrlTool';
import { runMCPCall } from './impl/mcpTool';
import {
  parsePatchesArgument,
  type PatchFilePatch,
  PatchFileTool,
  type PatchFileToolArgs,
  patchFileToolSchema,
} from './impl/patchFileTool';
import { ReadFileTool, type ReadFileToolArgs } from './impl/readFileTool';
import { ReadPdfTool, type ReadPdfToolArgs } from './impl/readPdfTool';
import { RenderMermaidTool } from './impl/renderMermaidTool';
import {
  checkProcessOutput,
  DEFAULT_TIMEOUT_MS,
  runCommand,
  runCommandToolSchema,
} from './impl/runCommandTool';
import {
  SearchFilesTool,
  type SearchFilesToolArgs,
  searchFilesToolSchema,
} from './impl/searchFilesTool';
import { runSearchMCPTools } from './impl/searchMcpToolsTool';
import {
  type WebSearchSettings,
  WebSearchTool,
  type WebSearchToolArgs,
} from './impl/webSearchTool';
import { WriteFileTool, type WriteFileToolArgs } from './impl/writeFileTool';
import { noopToolOutputSink, type ToolOutputSink } from './toolOutput';

// --- Skill directory resolution ---

/**
 * Resolve the base directory for `create_skill` based on the optional
 * `location` argument. Returns null for unknown values so the caller can
 * surface a clear error. Imports from `skillManager` are done lazily inside
 * the function to preserve the existing dynamic-import boundary that
 * avoids the circular dependency with `services/`.
 */
async function resolveCreateSkillBaseDir(location: unknown): Promise<string | null> {
  const { getProjectSkillsDir, getUserSkillsDir } = await import('../services/skillManager');
  if (location === undefined || location === null) return getProjectSkillsDir();
  if (location === 'project') return getProjectSkillsDir();
  if (location === 'user-profile') return getUserSkillsDir();
  return null;
}

// --- Per-request context type ---

/**
 * Carries all per-request/per-turn configuration that was previously stored
 * in module-level globals.  Thread this through handleToolCall() so that
 * concurrent HTTP requests see their own settings without cross-talk.
 */
/** A snapshot of one conversation's context window, in provider tokens. */
export interface ContextUsage {
  /** The window of the model that will read the next request. */
  windowTokens: number;
  /** Tokens the next request already carries (history plus tool schemas). */
  usedTokens: number;
}

export interface RequestContext {
  yoloMode: boolean;
  /**
   * Whether the model should be instructed to cite web-research sources as
   * numbered links with a trailing Sources list. Defaults to true. Read from
   * `Config.citeSources`; threaded here so the web_search/fetch_url tool-result
   * reminder and the sub-agent system prompt can gate on it.
   */
  /** `Config.citeSources`; ... */
  citeSources?: boolean;
  /** `Config.redactSecrets` ... */
  redactSecrets?: boolean;
  webSearch: WebSearchSettings;
  subAgent: SubAgentConfig;
  /** Tool names allowed by active always-apply skills; undefined = no restriction */
  allowedTools?: string[] | undefined;
  /** Tool names disabled for the main LLM (from user config) */
  disabledMainTools?: string[];
  /**
   * Per-request set of `mcp__<server>__<tool>` names the user has
   * pre-approved for this turn. Populated by the chat route from the
   * approval registry when an approval_request is resolved positively,
   * or eagerly when the server's `autoApprove` list covers the tool.
   * If the namespaced MCP tool name is in this list, `mcp_call`
   * proceeds without prompting. YOLO mode is also treated as an
   * implicit per-call approval regardless of this list.
   *
   * Stored as `string[]` to match the rest of the per-request
   * context; consumers (notably `runMCPCall`) wrap it in a `Set`
   * for O(1) membership checks.
   */
  mcpApprovals?: string[] | undefined;
  /** Per-request correlation ID used by route, sub-agent, and adapter diagnostics. */
  requestId?: string;
  /** Owning chat session ID used for diagnostic correlation. */
  sessionId?: number;
  /** The provider's id of the tool call being run, set for `run_subagents` (saved runs record it). */
  toolCallId?: string;
  /** Model name for the current request (top-level, used by tools like read_pdf even outside sub-agents) */
  model?: string;
  /** Context window size for the current request (top-level, used by tools like read_pdf even outside sub-agents) */
  numCtx?: number;
  /**
   * How full the CALLER's context window is right now. Supplied by whoever owns
   * the conversation a tool result is about to join: the chat route for the
   * main loop, and each sub-agent for its own history (a sub-agent's window
   * and history are not the parent's, so `numCtx` above would be wrong for it).
   * It is a function, not a number, because it must be read at the moment the
   * tool runs: the history grows during a turn. Returns `undefined` when the
   * owner cannot say. Used by `fetch_url` to decide whether a whole page fits.
   * `usedTokens` must count everything the next request carries: the history,
   * the tool schemas, and the tool-call turn still running (its assistant
   * message and the results already collected). A reporter that returns
   * `undefined` or a window of 0 means "unknown": `fetch_url` then returns the
   * page unchecked, with a note, and never falls back to `numCtx` (which is the
   * parent's, not necessarily this owner's).
   */
  contextUsage?: () => ContextUsage | undefined;
  /**
   * The pruning of the CALLER's own history, run by `manage_context`. Set by
   * whoever owns that history, like `contextUsage`: a sub-agent must never be
   * handed the parent's.
   */
  contextPruning?: ContextPruning | undefined;
  /**
   * Per-request identity token for working-directory tracking. Created
   * once per HTTP request (or sub-agent run) and threaded through to
   * tools that resolve relative paths via `resolveAgentPath`.
   */
  workingDirectoryScope?: WorkingDirectoryScope;
}

export interface SubAgentConfig {
  /** LLM provider (e.g. 'ollama', 'openai-compatible'). Threaded into the
   *  per-request LlmRequestContext so concurrent sub-agent runs do not
   *  clobber a shared adapter singleton. */
  provider?: 'ollama' | 'openai-compatible';
  /** Optional Bearer token for openai-compatible providers. */
  apiKey?: string;
  baseUrl: string;
  model: string;
  numCtx: number;
  compactionModel: string;
  /** Where a sub-agent's context-pruning events go; absent = not logged. */
  recordContextEvent?: (event: ContextEvent) => void;
  /** `Config.autoPruneToolResults`, inherited from the parent. */
  autoPruneToolResults?: boolean;
  /**
   * Request context for compaction calls. Normal sub-agent LLM calls
   * continue to use the provider/baseUrl above; this context is only for
   * the auto-compaction request.
   */
  compactionLlmRequestContext?: LlmRequestContext;
  /** Context window size for the compaction model/provider. */
  compactionNumCtx?: number;
  /**
   * Reasoning effort for the sub-agent's own COMPACTION calls, inherited from
   * the parent session's `compactionReasoningEffort`.
   *
   * Distinct from `reasoningEffort` below, which is the MAIN model's level and
   * governs the sub-agent's ordinary LLM calls. A session can run its chat
   * model at 'high' while its compaction model runs at 'off' (the default), and
   * forwarding the chat level to the summariser would quietly change what the
   * user chose.
   */
  compactionReasoningEffort?: ReasoningEffort;
  /**
   * Applies any model switch the user has requested mid-turn, mutating this
   * config in place. Called at the top of each sub-agent iteration so a
   * long-running `run_subagents` batch — which parks the main tool-call
   * loop for its whole duration — still swaps models at its next LLM call
   * instead of waiting for the batch to finish. A no-op when nothing is
   * pending. Same closure-back-into-route-scope shape as
   * {@link approvalRequester}.
   */
  refreshModels?: () => Promise<void>;
  /**
   * Splices any steering messages the user has queued for this running
   * sub-agent into its (loop-local) message history, mutating `messages`
   * in place. Called at the top of each sub-agent iteration, right after
   * {@link refreshModels}. Takes `messages` explicitly rather than
   * capturing it — unlike the model-switch registry, a sub-agent's history
   * is a local variable inside `runSingleAgent`, not part of this shared
   * config object, so there is nothing else to mutate in place. A no-op
   * when undefined or when nothing is queued for this agent.
   */
  applySteerMessages?: (messages: ChatMessage[], agentId: string) => Promise<void>;
  /**
   * Reasoning effort for OpenAI-compatible providers. Maps to the
   * wire `reasoning_effort` field. When 'off', sub-agents send
   * `reasoning_effort: 'none'` which is required for models that
   * have reasoning forced on by the provider (e.g. gpt-5.6-luna
   * on the Airia gateway) when function tools are present.
   * Inherited from the parent session's setting.
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * `Config.redactSecrets`, inherited from the parent session.
   *
   * It decides whether the secrets in the tool arguments AND the tool
   * results are redacted out of the sub-agent's compaction summaries — the
   * same switch the main session's compaction honours, so a sub-agent cannot
   * quietly apply a different policy to the same conversation.
   */
  redactSecrets?: boolean;
  tools: ToolDefinition[];
  /**
   * Sub-agent-local approval ledger for `mcp_call`. The chat route
   * seeds this with the parent's already-approved namespaced tool
   * names when the sub-agent's loop starts (Phase 3.4 — closes
   * the "sub-agent ignores parent pre-approvals" gap documented
   * in the Phase 1 bug-hunt). The sub-agent's approval-UX hook
   * ALSO mutates this set on a positive decision (via
   * `grantedTools`), so a single sub-agent loop that calls the
   * same MCP tool repeatedly doesn't re-prompt.
   *
   * Stored as `string[]` to match the rest of the per-request
   * context; consumers (notably `runMCPCall`) wrap it in a
   * `Set` for O(1) membership checks.
   */
  mcpApprovals?: string[] | undefined;
  /**
   * Optional hook for the parent chat route to receive an approval
   * request from inside a sub-agent. The sub-agent invokes this
   * when it tries to call a tool that requires user approval (e.g.
   * `run_command` outside YOLO mode). The chat route is responsible
   * for surfacing the request to the user (typically by sending an
   * `approval_request` SSE event on the parent's stream and
   * awaiting the corresponding /api/approve POST).
   *
   * If undefined, sub-agents fall back to the legacy behaviour:
   * run_command prompts the user via the TUI's confirm prompt (if
   * any) and proceeds. The web UI always provides this hook, so
   * the fallback is only hit in tests and the legacy TUI.
   */
  approvalRequester?: (request: {
    toolName: string;
    risk: 'command' | 'network' | 'file' | 'mcp' | 'other';
    args: unknown;
  }) => Promise<{ approved: boolean; grantedTools?: string[] }>;
  /**
   * Optional hook for the parent chat route to learn about a context-window
   * cap that a *sub-agent's* LLM call discovered reactively. A sub-agent runs
   * its own LLM calls, so a provider 400 that names the real cap (e.g.
   * llama-server's "request (N tokens) exceeds the available context size
   * (M tokens)") is otherwise invisible to the route: the route's own
   * reactive 400 branch only sees errors from the main loop's calls.
   *
   * The sub-agent has already folded `cap` into its own config (numCtx and,
   * when the compaction runtime is the same server+model, compactionNumCtx)
   * and into the resolver's discovered-cap cache before invoking this hook.
   * The route is responsible for the remaining request-scoped effects:
   * lowering `effectiveNumCtx`, recording `modelContextLimit`, and emitting
   * the `context_limit_adjusted` status event so the client's token badge and
   * the main loop's own auto-compaction gate use the corrected cap for the
   * rest of this turn.
   *
   * A no-op when undefined — the legacy TUI and the test harnesses do not
   * provide it.
   */
  onContextLimitDiscovered?: (cap: number) => void;
}

// --- Shared tool argument and result types ---

export interface ToolCallArguments {
  /** `resume_subagent`: the saved run to continue. */
  handle?: string;
  /** `resume_subagent`: new direction for the resumed agent. */
  instruction?: string;
  /** `get_subagent_transcript`. */
  last_n_turns?: number;
  tools_only?: boolean;
  max_chars?: number;
  command?: string;
  shell?: string;
  timeout_seconds?: number;
  timeout_ms?: number;
  full_description?: boolean;
  cwd?: string;
  process_id?: number;
  poll_interval_seconds?: number;
  prompt?: string;
  queries?: string[] | string;
  max_queries?: number;
  use_playwright?: boolean;
  full_content?: boolean;
  accept_large_page?: boolean;
  url?: string;
  source?: string;
  path?: string;
  pattern?: string;
  file_filter?: string;
  literal?: boolean;
  case_insensitive?: boolean;
  max_results?: number;
  max_line_chars?: number;
  max_listed?: number;
  /** An array, or (as some models send it) a JSON-encoded string of one. */
  patches?: PatchFilePatch[] | string;
  head_chars?: number;
  tail_chars?: number;
  start?: number;
  length?: number;
  start_line?: number;
  end_line?: number;
  line_count?: number;
  content?: string;
  mode?: 'overwrite' | 'append' | 'create';
  agents?: Array<{
    id?: string;
    prompt?: string;
  }>;
  skill_name?: string;
  name?: string;
  description?: string;
  body?: string;
  alwaysApply?: boolean;
  autoInvoke?: boolean;
  globPatterns?: string[];
  allowedTools?: string[];
  location?: string;
  start_page?: number;
  end_page?: number;
  /** `manage_context`. */
  action?: string;
  ids?: string[] | string;
  extract_images?: boolean;
  diagram?: string;
  // MCP tool-call args (Phase 1). The LLM should call the namespaced
  // `mcp__<server>__<tool>` name directly, but we expose a single
  // `mcp_call` tool that splits the namespace for clarity.
  server?: string;
  tool?: string;
  arguments?: Record<string, unknown>;
}

/** Result returned by a tool command. Most tools only set content; vision tools also set images. */
export interface ToolCallResult {
  content: string;
  images?: string[];
  /**
   * Set where a failure is KNOWN (an unknown tool, unreadable arguments, a
   * rejection, a throw); never guessed from the text. Shown as an error on a
   * sub-agent's tool card; the main chat does not read it.
   */
  isError?: boolean;
  /** The user refused the call: an error, but never one to try again. */
  rejected?: boolean;
  /**
   * Set by the sub-agent tools: the saved runs of agents that stopped or failed
   * and can be resumed. The chat route attaches each to that agent's trace.
   */
  savedRuns?: { agentId: string; handle: string; status: 'stopped' | 'failed' }[];
}

// --- Command interface ---

export interface IToolCommand {
  execute(
    args: ToolCallArguments,
    onProgress?: (message: string) => void,
    output?: ToolOutputSink,
    context?: RequestContext,
    signal?: AbortSignal
  ): Promise<ToolCallResult>;
}

// --- Tool permission helper ---

/**
 * Checks whether a tool is allowed by the current RequestContext.
 * Returns an error string if the tool is not allowed, or null if it is.
 */
function checkToolAllowed(toolName: string, context?: RequestContext): string | null {
  if (
    context?.allowedTools &&
    context.allowedTools.length > 0 &&
    !context.allowedTools.includes(toolName)
  ) {
    return `[Error: tool "${toolName}" is not allowed by the currently active skills. Allowed tools: ${context.allowedTools.join(', ')}]`;
  }
  return null;
}

// --- Web search settings resolution ---

/**
 * Resolves the per-request web-search settings. Chat requests include the
 * resolved compaction context on these settings, while the provider/baseUrl/
 * apiKey fields remain the legacy fallback for callers that do not provide
 * one. Returns `null` when no request settings are available so callers can
 * use `defaultWebSearchSettings()` (for example, direct unit-test calls).
 */
function resolveWebSearchSettings(context?: RequestContext): WebSearchSettings | null {
  return context?.webSearch ?? null;
}

/**
 * Citation reminder appended to web_search / fetch_url tool results when the
 * user's "Cite Web Sources" setting is on (default). The numbered SOURCES
 * block itself is always present in the result text; this only adds the
 * explicit instruction to cite those sources in the answer. When `citeSources`
 * is undefined (no request context, e.g. unit tests) we default to NOT
 * appending, so direct tool callers don't get a spurious reminder.
 */
function appendCitationReminder(content: string, citeSources?: boolean): string {
  if (citeSources !== true) return content;
  return `${content}\n\nREMINDER: You MUST cite the sources above in your answer using numbered links ([1], [2], ...) next to the relevant claims, and list them at the end under a "Sources:" heading with each source name and full URL. Only use the real URLs from the SOURCES block above; never invent URLs or use result_N placeholders.`;
}

/**
 * Last-resort defaults for contexts that do not populate a request
 * context (e.g. unit tests calling the tool directly). Production
 * callers always go through `resolveWebSearchSettings(context)` first.
 */
function defaultWebSearchSettings(): WebSearchSettings {
  return {
    maxQueries: 3,
    resultsPerQuery: 3,
    requestTimeoutMs: DEFAULT_WEB_SEARCH_REQUEST_TIMEOUT_MS,
    perPageCharLimit: DEFAULT_WEB_SEARCH_PER_PAGE_CHAR_LIMIT,
    baseUrl: '',
    compactionModel: '',
  };
}

// --- Private adapter helpers ---

async function runWebSearch(
  args: WebSearchToolArgs,
  settings: WebSearchSettings,
  onProgress?: (message: string) => void,
  output: ToolOutputSink = noopToolOutputSink,
  signal?: AbortSignal
): Promise<string> {
  const tool = new WebSearchTool({
    settings: {
      ...settings,
      output,
    },
    onProgress: (message: string) => {
      output.writeLine(message);
      onProgress?.(message);
    },
  });
  return tool.run(args, signal);
}

async function runFetchUrl(
  args: FetchUrlToolArgs,
  settings: WebSearchSettings,
  onProgress?: (message: string) => void,
  output: ToolOutputSink = noopToolOutputSink,
  model?: string,
  numCtx?: number,
  signal?: AbortSignal,
  contextUsage?: () => ContextUsage | undefined,
  onFailure?: () => void
): Promise<string> {
  const tool = new FetchUrlTool({
    settings: {
      ...settings,
      output,
    },
    model,
    numCtx,
    contextUsage,
    ...(onFailure ? { onFailure } : {}),
    onProgress: (message: string) => {
      output.writeLine(message);
      onProgress?.(message);
    },
  });
  return tool.run(args, signal);
}

async function runReadFile(
  args: ReadFileToolArgs,
  output: ToolOutputSink = noopToolOutputSink,
  scope: WorkingDirectoryScope | undefined,
  model?: string,
  numCtx?: number,
  signal?: AbortSignal
): Promise<string> {
  const tool = new ReadFileTool({ output, scope, model, numCtx });
  return tool.run(args, signal);
}

async function runSearchFiles(
  args: SearchFilesToolArgs,
  scope: WorkingDirectoryScope | undefined,
  signal?: AbortSignal
): Promise<string> {
  const tool = new SearchFilesTool({ scope });
  return tool.run(args, signal);
}

async function runPatchFile(
  args: PatchFileToolArgs,
  output: ToolOutputSink = noopToolOutputSink,
  scope: WorkingDirectoryScope | undefined,
  signal?: AbortSignal
): Promise<string> {
  const tool = new PatchFileTool({ output, scope });
  return tool.run(args, signal);
}

async function runWriteFile(
  args: WriteFileToolArgs,
  scope: WorkingDirectoryScope | undefined,
  signal?: AbortSignal
): Promise<string> {
  const tool = new WriteFileTool({ scope });
  return tool.run(args, signal);
}

function runFetchImage(
  args: FetchImageToolArgs,
  onProgress?: (message: string) => void,
  output: ToolOutputSink = noopToolOutputSink,
  signal?: AbortSignal
): Promise<FetchImageResult> {
  const tool = new FetchImageTool({
    onProgress: (message: string) => {
      output.writeLine(message);
      onProgress?.(message);
    },
  });
  return tool.run(args, signal);
}

async function runReadPdf(
  args: ReadPdfToolArgs,
  output: ToolOutputSink = noopToolOutputSink,
  scope: WorkingDirectoryScope | undefined,
  model?: string,
  numCtx?: number,
  signal?: AbortSignal
): Promise<ToolCallResult> {
  const tool = new ReadPdfTool({ output, scope, model, numCtx });
  return tool.run(args, signal);
}

// --- Tool command registry ---

export const toolRegistry = new Map<string, IToolCommand>([
  [
    'manage_context',
    {
      async execute(args, _onProgress, _output, context) {
        const permErr = checkToolAllowed('manage_context', context);
        if (permErr) return { content: permErr };
        if (!context?.contextPruning) {
          return { content: '[Error: manage_context is not available here.]', isError: true };
        }
        return { content: context.contextPruning.execute(args) };
      },
    },
  ],
  [
    'run_command',
    {
      async execute(args, onProgress, output = noopToolOutputSink, context, signal) {
        const permErr = checkToolAllowed('run_command', context);
        if (permErr) return { content: permErr };
        if (!args.command) return { content: '[Error: missing required argument "command"]' };
        let timeoutMs = DEFAULT_TIMEOUT_MS;
        if (args.timeout_seconds !== undefined && args.timeout_ms !== undefined) {
          return {
            content:
              '[Error: send either "timeout_seconds" or "timeout_ms", not both. Nothing was run.]',
          };
        }
        if (args.timeout_seconds !== undefined) {
          const parsedTimeoutMs = parsePositiveTimeoutMs(args.timeout_seconds);
          if (parsedTimeoutMs === null) {
            return {
              content: `[Error: invalid argument "timeout_seconds" (expected a positive finite number, at most ${MAX_TIMEOUT_SECONDS})]`,
            };
          }
          timeoutMs = parsedTimeoutMs;
        } else if (args.timeout_ms !== undefined) {
          const parsedTimeoutMs = parsePositiveTimeoutMsFromMs(args.timeout_ms);
          if (parsedTimeoutMs === null) {
            return {
              content: `[Error: invalid argument "timeout_ms" (expected a positive finite number of milliseconds, at most ${MAX_TIMEOUT_MS})]`,
            };
          }
          timeoutMs = parsedTimeoutMs;
        }
        const cwd =
          typeof args.cwd === 'string' && args.cwd.trim().length > 0 ? args.cwd : undefined;
        if (args.cwd !== undefined && cwd === undefined) {
          return { content: '[Error: invalid argument "cwd" (expected a non-empty string)]' };
        }
        let failed = false;
        const commandOutput = await runCommand(
          args.command,
          args.shell,
          timeoutMs,
          onProgress,
          cwd,
          output,
          context?.workingDirectoryScope,
          context?.yoloMode ?? false,
          signal,
          context?.sessionId,
          context?.redactSecrets ?? true,
          () => {
            failed = true;
          }
        );
        return {
          content: withUnknownArgumentNote(commandOutput, args, runCommandToolSchema),
          ...(failed ? { isError: true } : {}),
        };
      },
    },
  ],
  [
    'check_process_output',
    {
      async execute(args, onProgress, _output, context, signal) {
        const permErr = checkToolAllowed('check_process_output', context);
        if (permErr) return { content: permErr };
        if (args.process_id === undefined) {
          return { content: '[Error: missing required argument "process_id"]' };
        }
        let waitMs = 0;
        if (args.poll_interval_seconds !== undefined) {
          const parsedWaitMs = parsePositiveTimeoutMs(args.poll_interval_seconds);
          if (parsedWaitMs === null) {
            return {
              content: `[Error: invalid argument "poll_interval_seconds" (expected a positive finite number, at most ${MAX_TIMEOUT_SECONDS})]`,
            };
          }
          waitMs = parsedWaitMs;
        }

        return { content: await checkProcessOutput(args.process_id, waitMs, onProgress, signal) };
      },
    },
  ],
  [
    'web_search',
    {
      async execute(args, onProgress, output = noopToolOutputSink, context, signal) {
        const permErr = checkToolAllowed('web_search', context);
        if (permErr) return { content: permErr };
        const parsedQueries = parseQueriesInput(args.queries);
        const webArgs: WebSearchToolArgs = {};

        if (typeof args.prompt === 'string' && args.prompt.trim().length > 0) {
          webArgs.prompt = args.prompt;
        }
        if (parsedQueries.length > 0) {
          webArgs.queries = parsedQueries;
        }
        if (args.max_queries !== undefined) {
          const parsedMaxQueries = parsePositiveInteger(args.max_queries, 1, 10);
          if (parsedMaxQueries === null) {
            return {
              content:
                '[Error: invalid argument "max_queries" (expected an integer between 1 and 10)]',
            };
          }
          webArgs.max_queries = parsedMaxQueries;
        }
        if (args.use_playwright === true) {
          webArgs.use_playwright = true;
        }

        if (!webArgs.prompt && (!webArgs.queries || webArgs.queries.length === 0)) {
          return { content: '[Error: web_search requires either "prompt" or "queries"]' };
        }

        const content = await runWebSearch(
          webArgs,
          resolveWebSearchSettings(context) ?? defaultWebSearchSettings(),
          onProgress,
          output,
          signal
        );
        return { content: appendCitationReminder(content, context?.citeSources) };
      },
    },
  ],
  [
    'fetch_url',
    {
      async execute(args, onProgress, output = noopToolOutputSink, context, signal) {
        const permErr = checkToolAllowed('fetch_url', context);
        if (permErr) return { content: permErr };
        if (typeof args.url !== 'string' || args.url.trim().length === 0) {
          return { content: '[Error: missing required argument "url"]' };
        }
        let failed = false;
        const content = await runFetchUrl(
          {
            url: args.url,
            use_playwright: args.use_playwright === true,
            // Whole page unless the model asks for a summary with `false`.
            full_content: args.full_content !== false,
            accept_large_page: args.accept_large_page === true,
          },
          resolveWebSearchSettings(context) ?? defaultWebSearchSettings(),
          onProgress,
          output,
          context?.model, // Use parent's Airia model, not the subagent's local model
          context?.numCtx,
          signal,
          context?.contextUsage,
          () => {
            failed = true;
          }
        );
        return {
          content: appendCitationReminder(content, context?.citeSources),
          ...(failed ? { isError: true } : {}),
        };
      },
    },
  ],
  [
    'fetch_image',
    {
      async execute(args, onProgress, output = noopToolOutputSink, context, signal) {
        const permErr = checkToolAllowed('fetch_image', context);
        if (permErr) return { content: permErr };
        if (typeof args.source !== 'string' || args.source.trim().length === 0) {
          return { content: '[Error: missing required argument "source"]' };
        }
        return runFetchImage({ source: args.source }, onProgress, output, signal);
      },
    },
  ],
  [
    'read_file',
    {
      async execute(args, _onProgress, output = noopToolOutputSink, context, signal) {
        const permErr = checkToolAllowed('read_file', context);
        if (permErr) return { content: permErr };
        if (typeof args.path !== 'string' || args.path.trim().length === 0) {
          return { content: '[Error: missing required argument "path"]' };
        }
        return {
          content: await runReadFile(
            {
              path: args.path,
              head_chars: args.head_chars,
              tail_chars: args.tail_chars,
              start: args.start,
              length: args.length,
              start_line: args.start_line,
              end_line: args.end_line,
              line_count: args.line_count,
            },
            output,
            context?.workingDirectoryScope,
            context?.subAgent?.model ?? context?.model,
            context?.subAgent?.numCtx ?? context?.numCtx,
            signal
          ),
        };
      },
    },
  ],
  [
    'search_files',
    {
      async execute(args, _onProgress, _output = noopToolOutputSink, context, signal) {
        const permErr = checkToolAllowed('search_files', context);
        if (permErr) return { content: permErr };
        const searchOutput = await runSearchFiles(
          {
            pattern: args.pattern,
            path: args.path,
            file_filter: args.file_filter,
            literal: args.literal,
            case_insensitive: args.case_insensitive,
            max_results: args.max_results,
            timeout_seconds: args.timeout_seconds,
            max_line_chars: args.max_line_chars,
            max_listed: args.max_listed,
          },
          context?.workingDirectoryScope,
          signal
        );
        return { content: withUnknownArgumentNote(searchOutput, args, searchFilesToolSchema) };
      },
    },
  ],
  [
    'patch_file',
    {
      async execute(args, _onProgress, output = noopToolOutputSink, context, signal) {
        const permErr = checkToolAllowed('patch_file', context);
        if (permErr) return { content: permErr };
        if (typeof args.path !== 'string' || args.path.trim().length === 0) {
          return { content: '[Error: missing required argument "path"]' };
        }
        const parsedPatches = parsePatchesArgument(args.patches);
        if ('error' in parsedPatches) return { content: parsedPatches.error };
        const patchOutput = await runPatchFile(
          {
            path: args.path,
            patches: parsedPatches.patches,
          },
          output,
          context?.workingDirectoryScope,
          signal
        );
        return { content: withUnknownArgumentNote(patchOutput, args, patchFileToolSchema) };
      },
    },
  ],
  [
    'write_file',
    {
      async execute(args, _onProgress, _output = noopToolOutputSink, context, signal) {
        const permErr = checkToolAllowed('write_file', context);
        if (permErr) return { content: permErr };
        if (typeof args.path !== 'string' || args.path.trim().length === 0) {
          return { content: '[Error: missing required argument "path"]' };
        }
        if (typeof args.content !== 'string') {
          return { content: '[Error: missing required argument "content"]' };
        }
        return {
          content: await runWriteFile(
            {
              path: args.path,
              content: args.content,
              mode: args.mode,
            },
            context?.workingDirectoryScope,
            signal
          ),
        };
      },
    },
  ],
  [
    'run_subagents',
    {
      async execute(args, onProgress, output = noopToolOutputSink, context, signal) {
        const permErr = checkToolAllowed('run_subagents', context);
        if (permErr) return { content: permErr };
        const { SubAgentTool } = await import('./impl/subAgentTool');
        const tool = new SubAgentTool();
        return tool.execute(args, onProgress, output, context, signal);
      },
    },
  ],
  [
    'get_subagent_transcript',
    {
      async execute(args, _onProgress, _output, context) {
        const permErr = checkToolAllowed('get_subagent_transcript', context);
        if (permErr) return { content: permErr };
        const [{ executeGetSubagentTranscript }, { getSubagentRunStore }] = await Promise.all([
          import('./impl/getSubagentTranscriptTool'),
          import('@/services/history'),
        ]);
        return executeGetSubagentTranscript(args, context, async () => getSubagentRunStore());
      },
    },
  ],
  [
    'resume_subagent',
    {
      async execute(args, onProgress, output = noopToolOutputSink, context, signal) {
        const permErr = checkToolAllowed('resume_subagent', context);
        if (permErr) return { content: permErr };
        const { SubAgentTool } = await import('./impl/subAgentTool');
        return new SubAgentTool().resume(args, onProgress, output, context, signal);
      },
    },
  ],
  [
    'load_skill',
    {
      async execute(args, _onProgress, _output, context) {
        const permErr = checkToolAllowed('load_skill', context);
        if (permErr) return { content: permErr };
        if (typeof args.skill_name !== 'string' || args.skill_name.trim().length === 0) {
          return { content: '[Error: missing required argument "skill_name"]' };
        }

        // Dynamic import to avoid circular deps (skillManager imports from services/)
        const {
          getSkillByName,
          discoverSkills,
          loadSkillState,
          getEnabledSkills,
          invalidateSkillCache,
        } = await import('../services/skillManager');
        const skillName = args.skill_name.trim();
        const skill = getSkillByName(skillName);

        if (!skill) {
          // Cache may be stale — invalidate before re-discovering
          invalidateSkillCache();
          // Re-discover in case cache is stale
          const allSkills = discoverSkills();
          const state = loadSkillState();
          const enabled = getEnabledSkills(allSkills, state);
          const available = enabled
            .filter((s) => s.autoInvoke)
            .map((s) => s.name)
            .join(', ');
          return {
            content: `[Skill "${skillName}" not found or not enabled. Available skills: ${available || '(none)'}]`,
          };
        }

        return { content: skill.body };
      },
    },
  ],
  [
    'create_skill',
    {
      async execute(args, _onProgress, _output, context) {
        const permErr = checkToolAllowed('create_skill', context);
        if (permErr) return { content: permErr };
        if (typeof args.name !== 'string' || args.name.trim().length === 0) {
          return { content: '[Error: missing required argument "name"]' };
        }
        if (typeof args.description !== 'string' || args.description.trim().length === 0) {
          return { content: '[Error: missing required argument "description"]' };
        }
        if (typeof args.body !== 'string' || args.body.trim().length === 0) {
          return { content: '[Error: missing required argument "body"]' };
        }

        const sanitizedName = normalizeSkillName(args.name);

        const skillsBaseDir = await resolveCreateSkillBaseDir(args.location);
        if (skillsBaseDir === null) {
          return {
            content: `[Error: invalid location "${String(args.location)}". Must be "project" or "user-profile".]`,
          };
        }

        // Validate skill name to prevent path traversal. Shared with the UI so
        // the client cannot accept a name the server will silently rewrite.
        if (validateSkillName(args.name)) {
          return {
            content: `[Error: invalid skill name "${sanitizedName}". Names must be kebab-case, 1-64 chars, and may not contain path separators or "..".]`,
          };
        }

        const skillDir = path.resolve(skillsBaseDir, sanitizedName);
        if (!skillDir.startsWith(skillsBaseDir + path.sep) && skillDir !== skillsBaseDir) {
          return {
            content: `[Error: invalid skill name "${sanitizedName}". Names must be kebab-case, 1-64 chars, and may not contain path separators or "..".]`,
          };
        }

        const skillMdPath = path.join(skillDir, 'SKILL.md');

        const alwaysApply = args.alwaysApply === true;
        const autoInvoke = args.autoInvoke !== false; // default true

        let frontmatter = `---\nname: ${sanitizedName}\ndescription: ${args.description.trim()}\nalwaysApply: ${alwaysApply}\nautoInvoke: ${autoInvoke}\n`;

        if (Array.isArray(args.globPatterns) && args.globPatterns.length > 0) {
          frontmatter += `globPatterns: ${JSON.stringify(args.globPatterns)}\n`;
        }
        if (Array.isArray(args.allowedTools) && args.allowedTools.length > 0) {
          frontmatter += `allowedTools: ${JSON.stringify(args.allowedTools)}\n`;
        }

        frontmatter += `---\n\n${args.body.trim()}\n`;

        try {
          await fsp.mkdir(skillDir, { recursive: true });
          await fsp.writeFile(skillMdPath, frontmatter, 'utf8');

          // Dynamic import to avoid circular deps
          const { invalidateSkillCache } = await import('../services/skillManager');
          invalidateSkillCache();

          return { content: `Skill "${sanitizedName}" created successfully at ${skillMdPath}.` };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { content: `[Error: failed to create skill "${sanitizedName}": ${msg}]` };
        }
      },
    },
  ],
  [
    'read_pdf',
    {
      async execute(args, _onProgress, output = noopToolOutputSink, context, signal) {
        const permErr = checkToolAllowed('read_pdf', context);
        if (permErr) return { content: permErr };
        if (typeof args.path !== 'string' || args.path.trim().length === 0) {
          return { content: '[Error: missing required argument "path"]' };
        }
        const pdfArgs: ReadPdfToolArgs = {
          path: args.path,
          extract_images: args.extract_images === true,
        };
        if (args.start_page !== undefined) pdfArgs.start_page = args.start_page;
        if (args.end_page !== undefined) pdfArgs.end_page = args.end_page;
        return runReadPdf(
          pdfArgs,
          output,
          context?.workingDirectoryScope,
          context?.subAgent?.model ?? context?.model,
          context?.subAgent?.numCtx ?? context?.numCtx,
          signal
        );
      },
    },
  ],
  [
    'mcp_call',
    {
      async execute(args, _onProgress, _output, context, signal) {
        const permErr = checkToolAllowed('mcp_call', context);
        if (permErr) return { content: permErr };
        return runMCPCall(args, context, signal);
      },
    },
  ],
  [
    // Phase 3 (MCP Tool Search). Meta-tool: reads tool schema
    // metadata from the client manager, never invokes anything
    // dangerous, so it has no approval gate and no skill /
    // disabled-tool check. (It's the LLM's way of asking
    // "what's the shape of mcp__github__list_issues?" — the
    // answer is a JSON Schema, not a real call.)
    'search_mcp_tools',
    {
      async execute(args, _onProgress, _output, _context, _signal) {
        return runSearchMCPTools(args);
      },
    },
  ],
  [
    // Pre-flight syntax validator for Mermaid diagrams. The model
    // calls this before emitting a ```mermaid block so the user sees
    // a working diagram instead of a "Unable to render" placeholder.
    // The actual rendering is client-side (the React frontend loads
    // `mermaid` via npm). No approval gate: it is a pure validation
    // pass that reads no files, makes no network calls, and runs
    // entirely in-process.
    'render_mermaid',
    {
      async execute(args, onProgress, output = noopToolOutputSink, _context, signal) {
        const tool = new RenderMermaidTool({
          onProgress: (message: string) => {
            output.writeLine(message);
            onProgress?.(message);
          },
        });
        return tool.run({ diagram: args.diagram }, signal);
      },
    },
  ],
]);
