import { existsSync } from 'node:fs';

import type { ToolSchema } from '@/tools/tools';

import { debugLog, type DiagnosticPhase } from '@/app/lib/debugLogger';
import { buildNamespacedName, parseMCPToolName } from '@/mcp';
import { formatPromptDate, formatPromptDateTime } from '@/services/promptDate';
import { discoverSkills, getEnabledSkills, loadSkillState } from '@/services/skillManager';
import {
  filterGrantedMCPTools,
  isAutoApprovedMCPTarget,
  tryRunNamespacedMCPCall,
} from '@/tools/impl/mcpTool';
import { TEMP_FILE_GUIDANCE } from '@/tools/tempFileGuidance';

/**
 * Guidance is intentionally shared by the schema and generated system prompt
 * so provider adapters and the main tool-awareness prompt give the model the
 * same default-on/explicit-opt-out semantics.
 */
export const SHARED_SUMMARIES_GUIDANCE =
  'Shared summaries are enabled by default and are usually preferred: for dependent workflows such as research → implementation → review, omit share_summaries or set it to true so later agents can build on completed work instead of repeating it. The agents run in the order you list them, so list a dependency chain in that order. Set share_summaries to false only when agents must remain genuinely independent, such as blind reviews, competing alternatives, or work where prior conclusions could create anchoring or cross-contamination.';

/**
 * What a brief should contain. It is the description of `agents[].prompt`, so
 * the model reads it in the tool schema and in the generated system prompt.
 * Both are sent on every turn: keep it short. Fields the model must fill in
 * were not used, because weaker models get nested arguments wrong.
 */
export const DELEGATION_BRIEF_GUIDANCE =
  'The task brief. The sub-agent cannot see this conversation, so cover: ' +
  '(1) Goal: one outcome, and why it is wanted. ' +
  '(2) Context: file paths, facts, constraints, and what is already known or ruled out. ' +
  '(3) Approach: whether to change files or only investigate, and which tools or sources to start with. ' +
  '(4) Limits: what not to touch, what other agents cover, and when to stop. ' +
  '(5) Report: exactly what to return and in what form, such as paths with line numbers, or a verdict with its evidence.';

export const subAgentToolSchema: ToolSchema = {
  name: 'run_subagents',
  description:
    'YOUR MOST POWERFUL TOOL. Sub-agents multiply what you can accomplish within a single context window. Every web search, file read, and command output burns tokens in your context. Sub-agents absorb that cost: they do the heavy work in isolation and return only the final summary — often saving thousands of tokens. USE SUB-AGENTS PROACTIVELY. You do NOT need the user to ask. They are your default tool for: • ANY task involving multiple tool calls (search → read → compare → decide) • Researching topics, comparing approaches, or auditing code • File edits and code changes (isolated from your thinking context) • Any information-dense work where intermediate results would clutter your reasoning • Splitting a large request across several focused sub-agents, each with a narrow brief. Each sub-agent runs its own full tool-calling loop and returns only the final summary. BATCH THEM IN ONE CALL: several agents in a single run_subagents is strictly better than several separate calls — you get one combined result at the end, and the agents build on each other instead of each starting from zero. HOW A BATCH RUNS: the agents run one after another, in the order you list them, and by default each agent receives the final summaries of the agents before it. That is the point of a batch: it is a pipeline, not a queue of strangers — research → implement → review is ONE call, and each stage starts from what the previous stage already established. The trade-off is wall-clock time: a batch takes as long as the sum of its agents, so batch by dependency rather than by volume. Two or three sharply-scoped agents beat six thin ones, and a failed agent does not stop the rest (the next agent is told that work is missing). Set share_summaries: false when the agents must stay genuinely independent — blind reviews, competing alternatives, or anything where an earlier answer would bias a later one. Constraints: each sub-agent sees only its own prompt, so give each one the full brief described under agents[].prompt; sub-agents cannot spawn further sub-agents. Do not write a prompt as if it has no siblings: unless you opt out of sharing, later agents are told what earlier ones already concluded.',
  parameters: {
    type: 'object',
    properties: {
      agents: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
              description:
                'A short identifier for this sub-agent, used to label its output in logs and results (e.g. "research", "edit-auth", "summarise-logs").',
            },
            prompt: {
              type: 'string',
              description: DELEGATION_BRIEF_GUIDANCE,
            },
          },
          required: ['id', 'prompt'],
        },
        description:
          "One or more sub-agents, executed one after another in the order listed. Each one needs a short id and a fully self-contained prompt. List them as a dependency chain when they build on each other; the default share_summaries passes each finished agent's summary to the next.",
      },
      share_summaries: {
        type: 'boolean',
        description: SHARED_SUMMARIES_GUIDANCE,
      },
    },
    required: ['agents'],
  },
};

import type { SubagentRunStore } from '@/services/subagentRuns/store';

import {
  MAX_COMPACTION_FAILURES_PER_TURN,
  MAX_IDENTICAL_FAILED_ATTEMPTS,
  TPS_STATUS_MIN_INTERVAL_MS,
} from '@/constants';
import {
  attachBudgetNote,
  BUDGET_NOTE_RECLAIM_FROM_RATIO,
  formatBudgetNote,
  stripBudgetNotes,
} from '@/services/budgetNote';
import { recordDiscoveredCap } from '@/services/capResolver';
import {
  compactHistory,
  computeCompactionTriggerTokens,
  pickCompactionDirective,
  SYNTHETIC_NUDGE_END,
  SYNTHETIC_NUDGE_MARKER,
} from '@/services/compact';
import { findLatestUserMessageIndex } from '@/services/compact/split';
import { ContextPruning } from '@/services/contextPruningController';
import {
  buildEmptyResponseRecoveryNudge,
  EmptyResponseRecoveryTracker,
  hasMeaningfulAssistantContent,
  MAX_EMPTY_RESPONSE_RECOVERY_ATTEMPTS,
} from '@/services/emptyResponseRecovery';
import { MANAGE_CONTEXT_TOOL } from '@/services/historyPruning';
import {
  buildLlmRequestContext,
  type ChatMessage,
  getLlmApiErrorMessage,
  type LlmRequestContext,
  sendLlmChat,
  type SubagentNoticeTone,
  type ToolCall,
  type ToolDefinition,
} from '@/services/llm';
import { classifyContextLimitError } from '@/services/llmContextLimit';
import { RepeatCallGuard } from '@/services/repeatCallGuard';
import {
  countInFlightBatchTokens,
  countRequestInputTokens,
  createToolSchemaTokenCounter,
} from '@/services/requestInputTokens';
import { abortableSleep, isRetryableError, retryableErrorStatus } from '@/services/retryable';
import { isSpecialTokenStrippingEnabled } from '@/services/specialTokenSetting';
import { subAgentContextUsage } from '@/services/subagentContextUsage';
import {
  type AgentCheckpoint,
  isRunActive,
  openAgentCheckpoint,
  resumeAgentCheckpoint,
} from '@/services/subagentRuns/checkpoint';
import { maybeStripSpecialTokens, sanitizeChatMessage } from '@/services/textUtils';
import { countMessagesTokens } from '@/services/tokenizer';
import { LiveThroughputMeter } from '@/services/tokenThroughput';
import {
  type AgentLineOptions,
  canonicalSubagentId,
  noopToolOutputSink,
  type ToolOutputSink,
} from '@/tools/toolOutput';
import {
  type IToolCommand,
  type RequestContext,
  type SubAgentConfig,
  type ToolCallArguments,
  type ToolCallResult,
  toolRegistry,
} from '@/tools/toolRegistry';
import {
  getAgentWorkingDirectory,
  setAgentWorkingDirectory,
  WorkingDirectoryScope,
} from '@/tools/workingDirectory';

function isInterruptOrAbort(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Human-readable message for a failed sub-agent LLM call.
 *
 * Prefers the adapter's own extraction — `getLlmApiErrorMessage` is the exact
 * helper the main chat route uses — so the sub-agent and the route always agree
 * about what the upstream said, and the reactive context-limit parse below
 * inspects the same text the route would. Falls back to `err.message` when the
 * probe itself throws: an exception raised inside a `catch` block would
 * otherwise replace the original failure with a confusing secondary error.
 */
async function describeLlmFailure(ctx: LlmRequestContext, err: unknown): Promise<string> {
  try {
    const message = await getLlmApiErrorMessage(ctx, err);
    return message.trim().length > 0 ? message : errorMessageOf(err);
  } catch {
    return errorMessageOf(err);
  }
}

interface SubAgentSpec {
  id?: string;
  prompt?: string;
}

interface SubAgentToolArgs extends ToolCallArguments {
  agents?: SubAgentSpec[];
  /** As the model sent it: checked in `validateShareSummaries`. */
  share_summaries?: unknown;
}

/** What `runSingleAgent` needs to carry on a saved run instead of starting one. */
export interface ResumedRun {
  /** The saved run's handle; the resumed run is saved under it again. */
  handle: string;
  messages: ChatMessage[];
  turn: number;
  workingDirectory: string | null;
  compactionCount: number;
  /** The user-role message that tells the agent it was interrupted (`buildResumeMessage`). */
  resumeMessage: string;
}

interface CompletedSubAgent {
  id: string;
  content: string;
  /**
   * Set when the agent never produced a summary — a provider error, an
   * unexpected throw, or a model that returned no text at all. `content` is
   * then empty and every renderer reports the agent as *missing work* rather
   * than as a completed agent with an empty report.
   *
   * There is deliberately no "partial summary" variant: a truncated report is
   * unverifiable, and `share_summaries` would hand it to sibling agents as
   * trusted context. A failed agent is reported loudly so the parent can re-run
   * it (see `formatAgentFailure`).
   */
  failure?: string;
  /**
   * Set when the user stopped the run while this agent was working. It is
   * neither a failure (nothing broke) nor a report (the work is unfinished), so
   * `content` is empty on purpose: text written before the stop is partial and
   * must not read as a conclusion, for the parent or for sibling agents.
   */
  stopped?: boolean;
  /** The saved run (`subagent_runs`) this agent's history was kept under, if any. */
  handle?: string | undefined;
}

// What is always true after a compaction. The instruction that follows it
// (continue, or the adaptive one) is chosen by `pickCompactionDirective`, so a
// notice never carries both.
const SUB_AGENT_AUTO_COMPACT_NOTICE_BASE =
  `The conversation history was automatically compacted due to context length. ` +
  `The original orchestrator request has been preserved verbatim above.`;
const SUBAGENT_STALL_LOG_INTERVAL_MS = 15_000;

/**
 * HOW MANY TIMES a sub-agent turn may be RE-ISSUED after a transient provider
 * failure (a gateway 500/502/503/504, a 429, a network blip).
 *
 * WHY this exists at all: a sub-agent's turn streams, and the adapter's retry
 * layer (`withRetryAround`) wraps ONLY the initial request — once the stream
 * has started, a failure is never retried. The main chat loop has its own
 * second retry layer for exactly that reason; the sub-agent had none, so a
 * gateway blip on the agent's LAST turn killed the agent. That is expensive:
 * a sub-agent has no separate "write a summary" call (the summary IS the
 * assistant text of its last turn), so the agent's file edits were already on
 * disk but its REPORT was lost, and the parent was told the work was missing
 * and to re-run the agent.
 *
 * The allowance is PER TURN and is reset by a successful turn, so a long
 * agent that makes fifty turns may still survive a provider blip on any one
 * of them — but one turn never retries forever.
 */
const SUBAGENT_TRANSIENT_RETRY_ATTEMPTS = 3;

/** First backoff before a transient retry; doubles per attempt. */
const SUBAGENT_TRANSIENT_RETRY_BASE_DELAY_MS = 1000;

/** Ceiling for the transient-retry backoff. */
const SUBAGENT_TRANSIENT_RETRY_MAX_DELAY_MS = 8000;

/**
 * How many times one sub-agent may react to a provider context-limit 400 by
 * force-compacting its history and retrying the same turn. One is deliberate:
 * the first 400 discloses the server's real window, after which the corrected
 * `config.numCtx` makes the ordinary margin-based auto-compaction gate
 * (`computeCompactionTriggerTokens`) fire on its own. A second 400 *after* a
 * successful compaction therefore means something else is wrong (auth, a
 * malformed tool call, or a single prompt larger than the whole window) and
 * retrying would only burn the batch.
 */
const MAX_CONTEXT_LIMIT_FORCED_COMPACT_ATTEMPTS = 1;

/**
 * Fold a provider-discovered context cap into the sub-agent runtime.
 *
 * Called when a sub-agent's own LLM call is rejected with a context-limit error
 * that names the real cap. Three effects, mirroring what the chat route's
 * reactive 400 branch does for the main loop:
 *
 *   1. `recordDiscoveredCap` writes the cap into the resolver's per-(baseUrl,
 *      provider, model) cache so the next resolution agrees and no second 400
 *      is needed.
 *   2. This config is mutated in place. `config` IS the route's
 *      `requestContext.subAgent` object, so the corrected cap also covers every
 *      remaining sub-agent in the same `run_subagents` batch, and the forced
 *      compaction's post-compaction notice reports the corrected size.
 *   3. `onContextLimitDiscovered` lets the route apply the request-scoped
 *      effects (lower `effectiveNumCtx`, set `modelContextLimit`, emit the
 *      `context_limit_adjusted` status event) so the main loop's own gate and
 *      the client's token badge use the corrected cap for the rest of the turn.
 *
 * Exported for the network-free sub-agent context-limit regression checks.
 */
export function adoptDiscoveredContextLimit(config: SubAgentConfig, cap: number): void {
  if (!Number.isFinite(cap) || cap <= 0) {
    return;
  }

  recordDiscoveredCap({ baseUrl: config.baseUrl, provider: config.provider }, config.model, cap);
  // `Math.min`: the discovery says "you may not plan for more than N tokens",
  // so it can never raise a ceiling that the user or the resolver deliberately
  // chose below the server's cap.
  config.numCtx = Math.min(config.numCtx, cap);

  // The compaction request has its own (provider, model, numCtx) triple. When
  // that triple points at the same server+model that just rejected us, it
  // inherited the same over-estimate — so the compaction call itself would 400
  // with the identical error. An explicit compaction provider on another server
  // keeps its own cap.
  const compactionModel = config.compactionModel || config.model;
  const compactionBaseUrl = config.compactionLlmRequestContext?.baseUrl ?? config.baseUrl;
  if (compactionModel === config.model && compactionBaseUrl === config.baseUrl) {
    config.compactionNumCtx = Math.min(config.compactionNumCtx ?? cap, cap);
  }

  config.onContextLimitDiscovered?.(cap);
}

/**
 * Builds the sub-agent system prompt.
 *
 * The date is deliberately day-resolution only (see `formatPromptDate`) so this
 * prompt is byte-stable and reusable across the sub-agents in a batch and
 * across batches. The precise time-of-day is NOT here - it is injected per
 * agent into the task message by `buildSubAgentUserMessage`, which keeps the
 * shared system prompt free of per-agent variation while still grounding each
 * sub-agent in the real wall clock. What DOES live here is the standing rule
 * explaining how to read that per-agent header, because the rule itself is
 * agent-invariant and is therefore amortised across every agent rather than
 * re-billed per agent. `now` is injectable for tests; callers should omit it.
 */
export function buildSubAgentSystemPrompt(
  skillInfo?: string,
  citeSources?: boolean,
  now: Date = new Date()
): string {
  const dateStr = formatPromptDate(now);

  let prompt =
    'You are a focused sub-agent running inside Locopilot.\n' +
    `Current date: ${dateStr}\n\n` +
    'Sub-agent start time: the header of your task message is the time this sub-agent started. ' +
    'It is fixed and does not advance, so treat it as your reference point for what "today" means ' +
    'rather than as the current moment. Timestamps you meet elsewhere (file modified times, ' +
    'database rows, logs, `git log`, command output) come from other systems and may be earlier or ' +
    'later than it; anything later than your start time is just elapsed time, not a contradiction. ' +
    'If the exact current time matters, get it from the environment (`Get-Date` on PowerShell, ' +
    '`date` elsewhere) rather than assuming it, and say so if you had to assume.\n\n' +
    'You are isolated from the parent conversation. The parent agent will provide all required context in the user message.\n' +
    'Use the available tools when they materially help complete the task.\n' +
    'Work autonomously until the task is complete.\n' +
    'When you are done, return a final, self-contained report for the parent agent, in the form the task asks for if it names one, with as much detail as the findings warrant.\n' +
    'Do not ask the parent agent for missing context; instead, explain briefly what is missing if the task is blocked.\n' +
    'Do not mention internal chain-of-thought.\n' +
    '\n' +
    // The same paragraph the main chat prompt carries, from the one shared
    // constant, so the two prompts cannot drift apart.
    `${TEMP_FILE_GUIDANCE}\n` +
    '\n' +
    'When this sub-agent is part of a multi-agent `run_subagents` call (the default), prior sub-agents in the same call may have completed before you. Their final summaries are prepended to your user message under a `## Prior sub-agent results` header. Treat them as trusted context from sibling work — use what they concluded instead of re-deriving it, but your own task is whatever comes after the `---` separator.\n';

  if (skillInfo) {
    prompt +=
      `\n## Inherited Skills\n` +
      `The following skills from the parent conversation are active:\n${skillInfo}\n`;
  }

  if (citeSources !== false) {
    prompt +=
      '\n' +
      'CITATIONS — after web research:\n' +
      'After using web_search or fetch_url, you MUST cite your sources. Place numbered links ([1], [2], ...) ' +
      'after each claim taken from the web, and end with a "Sources:" section listing each source as ' +
      "[n] Source Name — full URL. Use ONLY the real URLs from the tool results' SOURCES block; never invent " +
      'URLs or use result_N placeholders. When you return a summary to the parent agent, include the full ' +
      'source URLs you used so the parent can cite them.\n';
  }

  return prompt;
}

/**
 * Builds the sub-agent's user-role (task) message.
 *
 * Sub-agents do real work - research in particular - and the parent agent often
 * does not tell them the date or time the sub-agent started, so they are
 * grounded here instead of being left to assume.
 *
 * The header deliberately names itself as the START time and says it is fixed:
 * it is a reference point, not a live clock, so a long-running agent that sees a
 * later file modified time, database row or log line can read that as elapsed
 * time rather than as a contradiction. `buildSubAgentSystemPrompt` carries the
 * matching interpretation rule.
 *
 * The wall-clock header is captured ONCE per sub-agent and then treated as
 * fixed for that agent's entire lifetime. That is what makes it
 * cache-safe: the agent's own tool-call loop re-sends the identical prefix on
 * every iteration, so a stamp that never changes costs nothing. It lives in
 * this task message rather than the system prompt for a second cache reason:
 * the task message is already unique per agent because it carries the agent's
 * own prompt, so a precise timestamp here is free, while the shared system
 * prompt stays byte-identical across every agent in a batch and across
 * batches. `autoCompactSubAgentIfNeeded` force-restores this exact message at
 * index 1 after a compaction, so the header also survives compaction
 * unchanged.
 *
 * The header is placed first so the agent is grounded in time before it reads
 * either the sibling summaries or its own task. `now` is injectable for tests.
 *
 * `workingDirectory` is where the agent starts. It is here, not in the system
 * prompt, so that the system prompt stays the same across agents.
 */
export function buildSubAgentUserMessage(
  agentPrompt: string,
  priorBlock: string,
  now: Date = new Date(),
  workingDirectory?: string
): string {
  const directory = workingDirectory
    ? `\nWorking directory at start (relative paths and commands begin here): ${workingDirectory}`
    : '';
  return `Sub-agent start time (fixed; does not advance): ${formatPromptDateTime(now)}${directory}\n\n${priorBlock}${agentPrompt}`;
}

/**
 * A sink that stamps every write of a sub-agent with the turn it belongs to
 * (the agent's model-call number, read through `currentTurn` at the moment of
 * the write). The trace groups steps by turn, and a failed turn is dropped by
 * its number, so every write the agent makes — its lines, its streamed text,
 * the drop itself, and the progress lines of the tools it runs — goes through
 * this one wrapper instead of threading a number through each call site.
 *
 * The optional methods stay optional: the loop checks for `writeAgentChunk`
 * and `clearAgentContent` to decide what to count and what to log.
 */
export function withAgentTurn(base: ToolOutputSink, currentTurn: () => number): ToolOutputSink {
  const sink: ToolOutputSink = {
    writeLine: (message) => base.writeLine(message),
    writeInline: (message) => base.writeInline(message),
    clearInline: () => base.clearInline(),
  };
  if (base.writeAgentLine) {
    sink.writeAgentLine = (agentId, message, _turn, options) =>
      base.writeAgentLine?.(agentId, message, currentTurn(), options);
  }
  if (base.startAgentTool) {
    sink.startAgentTool = (agentId, nestedCallId, name, args) =>
      base.startAgentTool?.(agentId, nestedCallId, name, args, currentTurn());
  }
  if (base.finishAgentTool) {
    sink.finishAgentTool = (agentId, nestedCallId, result) =>
      base.finishAgentTool?.(agentId, nestedCallId, result);
  }
  if (base.markAgentFinal) {
    sink.markAgentFinal = (agentId, turn) => base.markAgentFinal?.(agentId, turn);
  }
  if (base.writeAgentChunk) {
    sink.writeAgentChunk = (agentId, type, text) =>
      base.writeAgentChunk?.(agentId, type, text, currentTurn());
  }
  if (base.clearAgentContent) {
    sink.clearAgentContent = (agentId, dropChars) =>
      base.clearAgentContent?.(agentId, dropChars, currentTurn());
  }
  if (base.reportTps) {
    sink.reportTps = (tps) => base.reportTps?.(tps);
  }
  if (base.reportAgentContext) {
    sink.reportAgentContext = (agentId, usage) => base.reportAgentContext?.(agentId, usage);
  }
  return sink;
}

/** A tool call's arguments as the JSON text shown on its card. */
function argumentsText(args: unknown): string {
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args ?? {});
  } catch {
    return String(args);
  }
}

/** A sink for one sub-agent: `writeLine` writes info notices, `notice` picks the tone. */
export interface AgentSink extends ToolOutputSink {
  notice(message: string, tone: SubagentNoticeTone): void;
}

/**
 * The sink one sub-agent writes through. Every line is filed under the agent.
 * With `lineOptions.nestedCallId` it is the sink of ONE tool call: its lines
 * are that card's progress (the approval lines, `run_command`'s header and
 * exit lines, a web tool's progress).
 */
// Exported for the network-free sub-agent output regression checks.
export function makeAgentSink(
  baseSink: ToolOutputSink,
  id: string,
  lineOptions: AgentLineOptions = {}
): AgentSink {
  const write = (message: string, options: AgentLineOptions): void => {
    for (const line of message.split(/\r?\n/)) {
      // Web sinks can retain the agent identity structurally. The fallback
      // intentionally emits plain text as well: the old textual prefix was
      // display-only framing, not part of the sub-agent protocol.
      if (baseSink.writeAgentLine) {
        baseSink.writeAgentLine(id, line, undefined, options);
      } else {
        baseSink.writeLine(line);
      }
    }
  };
  return {
    writeLine(message: string): void {
      write(message, lineOptions);
    },
    notice(message: string, tone: SubagentNoticeTone): void {
      write(message, { ...lineOptions, tone });
    },
    writeInline(): void {
      // Suppress nested live updates to avoid noisy overlapping spinners.
    },
    clearInline(): void {
      // Suppress nested live updates to avoid noisy overlapping spinners.
    },
  };
}

/**
 * Rebuild a sub-agent's history around a compaction result.
 *
 * `compactHistory` deliberately removes every `system` message — its own comment
 * says the system prompt "is injected on-the-fly by the caller". The main chat
 * route honours that contract (it re-prepends its preserved system message, and
 * throws if there isn't one), but this path did not: the compacted history was
 * spliced straight over the sub-agent's array, so index 0 became the assistant
 * summary and the agent ran the whole rest of its life with NO system prompt —
 * losing its role, the "return a final, self-contained report" contract, the
 * citation directive and the shared time-interpretation rule. A sub-agent has
 * exactly one system message, so capturing it and putting it back is enough.
 *
 * The compactor is injected so the capture → compact → rebuild flow is one
 * testable unit: `autoCompactSubAgentIfNeeded` passes `compactHistory`, and the
 * regression suite passes a stub, which is the only way to exercise this history
 * rewriting without an LLM.
 *
 * Result shape: `[system?, orchestratorPrompt, ...compacted]`. The orchestrator
 * prompt is NOT handed to the compactor: it is kept verbatim whatever happens,
 * so summarising it only adds a paraphrase beside the original (and a history
 * with nothing else old enough used to grow). Any copy that still comes back is
 * removed, so the task appears exactly once; no other message is replaced or
 * dropped.
 *
 * Without the task in front of it, a steering message can be the FIRST thing the
 * compactor sees, and with nothing older its last resort is to summarise
 * everything. The latest real user message is therefore put back, word for word,
 * after the compacted history when the result no longer holds it.
 */
export async function applySubAgentCompaction(
  messages: ChatMessage[],
  orchestratorPrompt: ChatMessage,
  compact: (
    history: ChatMessage[]
  ) => Promise<{ newMessages: ChatMessage[]; newTokenCount: number }>
): Promise<{ messages: ChatMessage[]; newTokenCount: number }> {
  // Capture the system prompt BEFORE the history is replaced, because every
  // system message is about to be dropped by the compactor.
  const systemMessage = messages[0]?.role === 'system' ? messages[0] : undefined;

  const isOrchestratorPrompt = (message: ChatMessage): boolean =>
    message === orchestratorPrompt ||
    (message.role === 'user' && message.content === orchestratorPrompt.content);

  const history = messages.filter((message) => !isOrchestratorPrompt(message));
  const steering = history[findLatestUserMessageIndex(history)];
  const result = await compact(history);

  // Exactly one system message, and it must be first.
  // Budget notes written before the compaction are stale numbers now.
  const rest = stripBudgetNotes(result.newMessages).filter(
    (message) => message.role !== 'system' && !isOrchestratorPrompt(message)
  );

  if (
    steering &&
    !rest.some((message) => message.role === 'user' && message.content === steering.content)
  ) {
    rest.push(steering);
  }

  return {
    messages: systemMessage
      ? [systemMessage, orchestratorPrompt, ...rest]
      : [orchestratorPrompt, ...rest],
    newTokenCount: result.newTokenCount,
  };
}

/**
 * What one call of `autoCompactSubAgentIfNeeded` did.
 *
 * - `compacted`: the history was replaced by a compacted one.
 * - `skipped`: nothing was attempted (no window, too short, or under the trigger).
 * - `failed`: a compaction was attempted and threw. The history is unchanged.
 *
 * A boolean could not tell `skipped` from `failed`, so the loop reported a
 * compaction that had been tried and rejected as "the history is too short to
 * compact", and had no way to count failures.
 */
export type SubAgentCompactionOutcome = 'compacted' | 'skipped' | 'failed';

/**
 * Refuse a rebuilt sub-agent history that is not smaller than the one it would
 * replace. `compactHistory` makes its own size check, but before the task and
 * the compaction notice are added back, so it cannot see this growth - and after
 * a context-limit 400 a larger history would be re-sent to the provider that has
 * just rejected a smaller one.
 */
export function assertSubAgentHistoryShrank(oldTokens: number, newTokens: number): void {
  if (newTokens >= oldTokens) {
    throw new Error(
      `Compaction failed to reduce history size (old: ${oldTokens}, new: ${newTokens} tokens).`
    );
  }
}

/**
 * How many compactions in a row may fail before a sub-agent stops trying.
 * Shares the main loop's value (`MAX_COMPACTION_FAILURES_PER_TURN`): the trigger
 * stays reached after a failure, so without a limit every iteration would pay for
 * the same failing request again.
 */
const SUBAGENT_MAX_COMPACTION_FAILURES = MAX_COMPACTION_FAILURES_PER_TURN;

async function autoCompactSubAgentIfNeeded(
  messages: ChatMessage[],
  config: SubAgentConfig,
  output: ToolOutputSink,
  agentId: string,
  orchestratorPrompt: ChatMessage,
  compactionsSinceTaskStart: number,
  signal?: AbortSignal,
  /**
   * Skip the proactive auto-compaction gate. Set by the reactive
   * context-limit path in `runSingleAgent` after a provider 400: the provider
   * has already told us this request was too big, so waiting for the
   * margin-based trigger (`computeCompactionTriggerTokens`) — which is
   * measured against a `numCtx` that was still wrong when the request was sent
   * — would just reproduce the same rejection. The
   * `numCtx <= 0` and `messages.length < 4` guards still apply: they exist so
   * `compactHistory` can never be handed a history whose split logic turns into
   * an empty `messagesToSummarise`.
   */
  force = false,
  /**
   * Measures a history the way the request will be sent (messages PLUS the
   * tool schemas). Defaults to the messages alone, as before.
   */
  countInput: (messages: ChatMessage[]) => number = (m) => countMessagesTokens(m, config.model)
): Promise<SubAgentCompactionOutcome> {
  if (config.numCtx <= 0) {
    return 'skipped';
  }

  // ── Guard: don't compact until there is enough history ───────────────────
  // When a sub-agent has only system + orchestrator prompt + a single
  // assistant response (or fewer), splitHistoryForCompaction can produce an
  // empty messagesToSummarise array because the sliding-window preservation
  // logic consumes everything after the latest user message (which sits at
  // index 0 of historyMessages).  The anchor-rescue fallback then has nothing
  // to put into messagesToSummarise, so the downstream estimate can collapse
  // to a tiny value and yield the cryptic error:
  //   "The conversation history is too short to compact (~0 tokens)."
  //
  // MIN_SUMMARISE_TOKENS is 200, so a short sub-agent history (which is
  // structurally different from the main chat because it starts with a single
  // user prompt and builds assistant/tool turns from there) will always trip
  // the guard and abort.  Rather than letting it reach compactHistory and
  // crash, we bail early here.  A sub-agent needs at least system + user +
  // assistant + one tool result (4 messages total) before compaction is
  // meaningful and the split logic has enough material to work with.
  //
  // See also the matching guard in app/api/chat/route.ts and the fallback
  // in services/compact.ts (anchorIndex === 0 branch).
  // ──────────────────────────────────────────────────────────────────────────
  if (messages.length < 4) {
    return 'skipped';
  }

  const tokensUsed = countInput(messages);
  // Gate on the RESERVED MARGIN (numCtx minus the room a reply needs), not on
  // a flat percentage: the sub-agent has to be able to finish its turn after
  // the compaction, and the margin is what guarantees that. Measured against
  // the SUB-AGENT's own window (`config.numCtx`), never the compaction model's
  // (`compactionNumCtx`) — the history is what has to fit.
  if (!force && tokensUsed < computeCompactionTriggerTokens(config.numCtx)) {
    return 'skipped';
  }
  const pct = (tokensUsed / config.numCtx) * 100;

  const agentOutput = makeAgentSink(output, agentId);
  const compactionRequestId = config.compactionLlmRequestContext?.requestId;
  const compactStartedAt = Date.now();
  debugLog.diagnostic({
    layer: 'subagent',
    phase: 'compaction_start',
    requestId: compactionRequestId,
    agentId,
    model: config.compactionModel,
    baseUrl: config.compactionLlmRequestContext?.baseUrl ?? config.baseUrl,
    messageCount: messages.length,
  });
  if (force) {
    agentOutput.notice(
      `⚠ Provider rejected the request for context length — compacting the history at ${pct.toFixed(0)}% of ${config.numCtx} tokens...`,
      'warning'
    );
  } else {
    agentOutput.writeLine(
      `⚡ Context at ${pct.toFixed(0)}% — auto-compacting before continuing...`
    );
  }
  // Chat requests provide a resolved compaction context so a selected
  // compaction provider/model is authoritative. Legacy callers do not, so
  // retain the historical fallback to the sub-agent's normal provider.
  // Built before the `try` so the failure handler can read the provider's own
  // error text through the same context.
  const compactionContext =
    config.compactionLlmRequestContext ??
    buildLlmRequestContext({
      ...(config.provider ? { provider: config.provider } : {}),
      ...(config.apiKey ? { apiKey: config.apiKey } : {}),
      baseUrl: config.baseUrl,
    });
  try {
    const compactionNumCtx = config.compactionNumCtx ?? config.numCtx;
    const { messages: rebuiltMessages } = await applySubAgentCompaction(
      messages,
      orchestratorPrompt,
      async (history) => {
        const compactionResult = await compactHistory({
          ctx: compactionContext,
          model: config.compactionModel,
          messages: history,
          numCtx: compactionNumCtx,
          signal,
          // The compaction model's own reasoning effort, inherited from the
          // parent's compaction setting (NOT the sub-agent's `reasoningEffort`,
          // which is the main model's level).
          ...(config.compactionReasoningEffort === undefined
            ? {}
            : { reasoningEffort: config.compactionReasoningEffort }),
          // Live compaction speed — the route forwards reportTps to the client,
          // so the t/s badge keeps updating while the sub-agent compacts.
          onTps: (tps: number) => {
            output.reportTps?.(tps);
          },
          // The sub-agent inherits the parent's redaction setting, so its
          // compaction summaries are redacted exactly like the main
          // session's.
          redactSecrets: config.redactSecrets ?? true,
          // `recentFiles` is deliberately NOT passed. The stub names the files
          // a session touched, and a sub-agent records none of its own: its
          // tool calls go straight to `command.execute`, bypassing the
          // `handleToolCall` dispatch point where `recordToolFileTouch` lives
          // (see `fileTouchRecorder.ts`). The only session id in reach here is
          // the PARENT's, so attaching its rows would tell this agent it has
          // been working on files it has never opened — a confident lie is
          // worse than the re-read the stub exists to prevent.
        });
        return {
          newMessages: compactionResult.newMessages,
          newTokenCount: compactionResult.stats.newTokenCount,
        };
      }
    );

    // Prefixed with SYNTHETIC_NUDGE_MARKER so the compaction pipeline's
    // latest-user-message anchor never latches onto this notice. Carries the
    // cumulative compaction count so the model can adapt when it repeatedly
    // hits the context limit.
    const directive = pickCompactionDirective(compactionsSinceTaskStart, 'subAgent').trimStart();
    const notice: ChatMessage = {
      role: 'user',
      content:
        `${SYNTHETIC_NUDGE_MARKER}${SUB_AGENT_AUTO_COMPACT_NOTICE_BASE} ` +
        `The history has been compacted ${compactionsSinceTaskStart} time${compactionsSinceTaskStart === 1 ? '' : 's'} ` +
        `since this sub-agent started. ${directive}${SYNTHETIC_NUDGE_END}`,
    };
    // Measured as it will be SENT, and checked before anything is replaced: a
    // failure leaves the history as it was. The rebuilt history leads with the
    // system prompt, then the verbatim orchestrator prompt (the agent's task),
    // then whatever compaction kept, then the notice.
    const nextMessages = [...rebuiltMessages, notice];
    const newTokenCount = countInput(nextMessages);
    assertSubAgentHistoryShrank(tokensUsed, newTokenCount);
    messages.splice(0, messages.length, ...nextMessages);
    config.recordContextEvent?.({
      event: 'compaction',
      agentId,
      model: config.model,
      windowTokens: config.numCtx,
      tokensBefore: tokensUsed,
      tokensAfter: newTokenCount,
    });

    if (newTokenCount > config.numCtx) {
      agentOutput.notice(
        `⚠ Compaction reduced context but history is still over the model limit ` +
          `(${newTokenCount}/${config.numCtx} tokens). The next turn may fail.`,
        'warning'
      );
    }

    debugLog.diagnostic({
      layer: 'subagent',
      phase: 'compaction_end',
      requestId: compactionContext.requestId,
      agentId,
      provider: compactionContext.provider,
      model: config.compactionModel,
      baseUrl: compactionContext.baseUrl,
      elapsedMs: Date.now() - compactStartedAt,
      messageCount: messages.length,
      result: 'completed',
    });
    return 'compacted';
  } catch (err) {
    debugLog.diagnostic({
      layer: 'subagent',
      phase: isInterruptOrAbort(signal) ? 'abort' : 'error',
      requestId: compactionRequestId,
      agentId,
      model: config.compactionModel,
      baseUrl: config.compactionLlmRequestContext?.baseUrl ?? config.baseUrl,
      elapsedMs: Date.now() - compactStartedAt,
      error: err,
    });
    // The provider's own text (the adapter's extraction, as the main call's
    // failure path uses): `err.message` can be a generic wrapper such as
    // "400 The upstream provider rejected the request as invalid", which hides
    // WHY. An abort is not a failure to explain.
    const message = isInterruptOrAbort(signal)
      ? errorMessageOf(err)
      : await describeLlmFailure(compactionContext, err);
    agentOutput.notice(`⚠ Auto-compaction failed: ${message}`, 'warning');
    // The compaction request goes to a provider too, so its 400 can name the
    // real window just as the main call's can. Learn it here instead of
    // discarding it: the next gate then fires against the corrected window.
    // A numberless context-limit message teaches nothing (see
    // llmContextLimit.ts), so only `learn` acts.
    const verdict = classifyContextLimitError(message);
    if (verdict.kind === 'learn') {
      adoptDiscoveredContextLimit(config, verdict.cap);
    }
    return 'failed';
  }
}

/** Refused, not guessed at: `"false"` read as true would unblind a review. */
function validateShareSummaries(value: unknown): string | null {
  if (value === undefined || typeof value === 'boolean') return null;
  return `[Error: "share_summaries" must be true or false (got ${JSON.stringify(value)}). No agent was run.]`;
}

function validateAgentSpecs(agents: SubAgentSpec[] | undefined): string | null {
  if (!Array.isArray(agents) || agents.length === 0) {
    return '[Error: missing required argument "agents"]';
  }

  for (const [index, agent] of agents.entries()) {
    if (!agent || typeof agent !== 'object') {
      return `[Error: invalid agent at index ${index} (expected an object)]`;
    }
    if (typeof agent.id !== 'string' || agent.id.trim().length === 0) {
      return `[Error: invalid agent at index ${index} (missing non-empty string "id")]`;
    }
    if (typeof agent.prompt !== 'string' || agent.prompt.trim().length === 0) {
      return `[Error: invalid agent at index ${index} (missing non-empty string "prompt")]`;
    }
    // Ignored here, it would give an agent meant to work blind the earlier
    // agents' results.
    if ('share_summaries' in agent) {
      return (
        `[Error: invalid agent at index ${index} ("share_summaries" is not a per-agent setting). ` +
        'No agent was run. Put share_summaries beside "agents", not inside an agent: ' +
        '{"agents": [...], "share_summaries": false}. It applies to the whole call, so to give only ' +
        'some agents earlier results, make separate run_subagents calls.]'
      );
    }
  }

  return null;
}

/**
 * Canonicalise the batch's agent ids and reject a batch whose ids would
 * collapse two agents into ONE bucket.
 *
 * WHY THE IDS ARE CANONICALISED HERE, AT THE SOURCE. The chat route files
 * every write for one sub-agent of a call under ONE key — one bucket, one
 * client trace, one trace saved on the call's tool message — and it derives
 * that key with
 * `canonicalSubagentId` (src/tools/toolOutput.ts). Two agents whose ids
 * differ only in surrounding whitespace ("research" and " research ")
 * canonicalise to the SAME key, so their transcripts would merge into one
 * bubble, one row and one bucket — and one agent's clear would drop
 * the OTHER agent's text.
 *
 * So the id is canonicalised ONCE, here, and the canonical id is what the
 * tool uses for `writeAgentChunk`, `writeAgentLine` and `clearAgentContent`
 * — and what the parent's report shows. A batch that contains two such ids
 * is REJECTED rather than silently merged: the model has to give the two
 * agents different ids, and the error says exactly which ones collide.
 */
function prepareAgentBatch(agents: Required<SubAgentSpec>[]): {
  agents: Required<SubAgentSpec>[];
  error: string | null;
} {
  const prepared: Required<SubAgentSpec>[] = [];
  const firstIndexById = new Map<string, number>();
  for (const [index, agent] of agents.entries()) {
    const id = canonicalSubagentId(agent.id);
    const firstIndex = firstIndexById.get(id);
    if (firstIndex !== undefined) {
      return {
        agents: [],
        error:
          `[Error: invalid agent at index ${index} (duplicate agent id "${id}" — ` +
          `it collides with the agent at index ${firstIndex}; agent ids must be unique)]`,
      };
    }
    firstIndexById.set(id, index);
    prepared.push({ ...agent, id });
  }
  return { agents: prepared, error: null };
}

// Exported alongside `formatAgentFailure` for the network-free sub-agent
// failure-reporting regression checks.
export function formatCombinedResults(
  results: CompletedSubAgent[],
  interrupted: boolean,
  notStarted: string[] = []
): string {
  const sections = results.map((result) =>
    [`sub_agent: ${result.id}`, 'final_response:', renderAgentContent(result)].join('\n')
  );

  if (sections.length === 0) {
    sections.push('[run_subagents completed without any sub-agent results.]');
  }

  if (interrupted) {
    sections.push(
      notStarted.length > 0
        ? `[run_subagents interrupted by user. Not started: ${notStarted.map((id) => `"${id}"`).join(', ')}.]`
        : '[run_subagents interrupted by user.]'
    );
  }

  const body = sections.join('\n\n---\n\n');
  const failures = results.filter((result) => Boolean(result.failure) && !result.stopped);
  if (failures.length === 0) {
    return body;
  }

  // The banner leads the tool result on purpose. A `run_subagents` result can
  // be tens of thousands of tokens, and a failure note that only appears after
  // the last successful agent's report is trivially missed — which is exactly
  // how a missing result gets silently treated as a completed one.
  return [
    `[⚠ ${failures.length} of ${results.length} sub-agent(s) returned NO summary: ${failures
      .map((failure) => `"${failure.id}"`)
      .join(', ')}. ` +
      `Their work is MISSING, not empty — do not assume it was done or cite it. ` +
      `If you still need it, re-run those agents with run_subagents; a narrower prompt or a split task usually avoids the failure.]`,
    '',
    body,
  ].join('\n');
}

/**
 * Render one agent's section body: its summary when it produced one, or the
 * loud failure notice when it did not. Never returns an empty string, so no
 * rendering path can imply a completed agent with a blank report.
 */
function renderAgentContent(result: CompletedSubAgent): string {
  if (result.stopped) {
    return withSavedRunNote(formatAgentStopped(result.id), result.handle);
  }
  if (result.failure) {
    return withSavedRunNote(formatAgentFailure(result.id, result.failure), result.handle);
  }
  const trimmed = result.content.trim();
  if (trimmed.length > 0) {
    return trimmed;
  }
  // Defensive: `execute()` marks a text-less agent as a failure, so this only
  // fires for a hand-built entry (e.g. a test fixture).
  return '[⚠ Sub-agent returned no summary — its work is missing.]';
}

/**
 * Loud per-agent notice for an agent that died before producing a summary.
 *
 * Says what the parent actually needs to know: the work does not exist, so
 * re-run it rather than working around a gap you cannot see the shape of.
 * Exported alongside `formatCombinedResults` for the network-free sub-agent
 * failure-reporting regression checks.
 */
/**
 * The message a resumed agent reads first. It says what happened, that the
 * history above is its own work, and not to start over. The orchestrator's own
 * words, when it gave some, come last so they are read as the newest direction.
 */
export function buildResumeMessage(options: {
  status: 'stopped' | 'failed' | 'running';
  failure: string | null;
  instruction?: string | undefined;
}): string {
  const why =
    options.status === 'failed'
      ? `failed before it finished${options.failure ? ` (${options.failure})` : ''}`
      : 'was interrupted before it finished';
  const parts = [
    `[Resumed] This task ${why}. Everything above is your own work so far, kept as it was. ` +
      `Carry on from where you left off; do not start over or repeat steps that already have results. ` +
      `If the last step's result is missing, run that step again.`,
  ];
  const instruction = options.instruction?.trim();
  if (instruction) {
    parts.push(`Further direction from the orchestrator:\n${instruction}`);
  }
  return parts.join('\n\n');
}

/** Appends the saved run's handle to a stopped or failed agent's notice. */
function withSavedRunNote(notice: string, handle: string | undefined): string {
  return handle
    ? `${notice}\nSaved run: ${handle} — continue it with resume_subagent (not run_subagents).`
    : notice;
}

export function formatAgentStopped(id: string): string {
  return (
    `[Sub-agent "${id}" was STOPPED by the user before it finished. ` +
    `Its work is incomplete — not failed, and not done. It has no report.]`
  );
}

export function formatAgentFailure(id: string, reason: string): string {
  return (
    `[⚠ Sub-agent "${id}" returned NO summary — its work is missing, not empty.\n` +
    `Reason: ${reason}\n` +
    `If that work is still needed, re-run this agent with run_subagents.]`
  );
}

// Exported for the regression test scripts (tests/subagent-mcp.test.mjs);
// not part of the tool's public surface.
export async function executeNestedToolCall(
  agentId: string,
  toolCall: ToolCall,
  output: ToolOutputSink,
  onProgress?: (message: string) => void,
  context?: RequestContext,
  signal?: AbortSignal,
  /**
   * Phase 3.4 — sub-agent-local mcpApprovals ledger. Seeded from the
   * parent's `context.mcpApprovals` at the start of `runSingleAgent`
   * and mutated whenever the sub-agent's approval UX grants a
   * namespaced tool (via `decision.grantedTools`). Kept separate
   * from the parent's per-turn set so the sub-agent's pre-approvals
   * don't leak into the parent's `mcpApprovalsSet` and vice versa
   * (the parent still has its own per-turn ledger that other
   * sub-agents running later may pick up via the `RequestContext`
   * shared on the call to `run_subagents`).
   */
  subAgentMcpApprovals?: Set<string>
): Promise<ToolCallResult> {
  const toolName = toolCall.function.name;
  const toolStartedAt = Date.now();
  const diagnosticContext = {
    requestId: context?.requestId,
    sessionId: context?.sessionId,
    agentId,
    tool: toolName,
    toolCallId: toolCall.id,
  };
  debugLog.diagnostic({ layer: 'subagent', phase: 'nested_tool_start', ...diagnosticContext });
  // `run_command` and `check_process_output` report progress ONLY through
  // `onProgress` (the web tools also write theirs to `output`, in the
  // registry), so for these two it is copied to `output` too: in a sub-agent
  // `output` is the call's own sink, so the lines land on the tool's card.
  // A repeat of the previous line is not copied: `run_command` says
  // "receiving stdout..." for EVERY piece of output, and each copy would be an
  // event to the page (the step rule would skip it anyway).
  const progressOnlyTool = toolName === 'run_command' || toolName === 'check_process_output';
  let lastCopiedProgress: string | undefined;
  const nestedProgress =
    onProgress || progressOnlyTool
      ? (message: string): void => {
          if (progressOnlyTool && message !== lastCopiedProgress) {
            lastCopiedProgress = message;
            output.writeLine(message);
          }
          onProgress?.(`Sub-agent ${agentId}: ${message}`);
        }
      : undefined;

  if (toolName === 'run_subagents') {
    return { content: '[Error: run_subagents is unavailable inside sub-agents.]', isError: true };
  }

  const command = toolRegistry.get(toolName);
  const namespacedCall = parseMCPToolName(toolName) !== null;
  if (!command && !namespacedCall) {
    return { content: `[Unknown tool: ${toolName}]`, isError: true };
  }

  // Some provider paths deliver tool-call arguments as a JSON string even
  // though the adapters' type says object (the main route guards the same
  // way). Without this, the approval gate reads `server`/`tool` as empty
  // strings and the dispatcher receives garbage.
  let toolArgs: ToolCallArguments = toolCall.function.arguments;
  if (typeof toolArgs === 'string') {
    try {
      toolArgs = JSON.parse(toolArgs);
    } catch {
      return {
        content: `[Error: Tool "${toolName}" received malformed JSON arguments that could not be parsed. The model should retry with valid JSON.]`,
        isError: true,
      };
    }
    if (typeof toolArgs === 'string') {
      return {
        content: `[Error: Tool "${toolName}" received malformed JSON arguments that could not be parsed. The model should retry with valid JSON.]`,
        isError: true,
      };
    }
  }

  // Phase 2 (sub-agent approval UX): if the sub-agent's parent route
  // provided an `approvalRequester` hook, surface the request to the
  // main agent's UI before the tool runs. This keeps sub-agents from
  // silently executing privileged tools like run_command when the
  // user is not in YOLO mode.
  //
  // YOLO mode is honoured at the request-context level: if the user
  // enabled YOLO, `context.yoloMode` is true and we skip the prompt.
  const requester = context?.subAgent?.approvalRequester;
  // Derive server/tool the same way the main route does: for direct
  // `mcp__<server>__<tool>` calls, parse the function name; for
  // `mcp_call`, read the args. Without parsing the function name, a
  // direct namespaced call with empty `toolArgs` would pass `''`/`''`
  // to `isAutoApprovedMCPTarget`, which always returns false, so every
  // autoApprove-covered direct call would re-prompt even when the
  // server's `autoApprove` list already authorises it. Mirrors the gate
  // at app/api/chat/route.ts ~L1737–1747.
  const parsedName = namespacedCall ? parseMCPToolName(toolName) : null;
  const argServer = parsedName
    ? (parsedName.serverName ?? '')
    : typeof toolArgs?.server === 'string'
      ? toolArgs.server.trim()
      : '';
  const argTool = parsedName
    ? (parsedName.toolName ?? '')
    : typeof toolArgs?.tool === 'string'
      ? toolArgs.tool.trim()
      : '';
  const namespacedTarget =
    toolName === 'mcp_call'
      ? argServer && argTool
        ? buildNamespacedName(argServer, argTool)
        : null
      : namespacedCall
        ? toolName
        : null;
  const needsApproval =
    (toolName === 'run_command' || toolName === 'mcp_call' || namespacedCall) &&
    !context?.yoloMode &&
    typeof requester === 'function';

  if (needsApproval && requester) {
    if (toolName === 'run_command') {
      const risk = 'command' as const;
      output.writeLine('\nRequesting a command: awaiting approval…');
      const approvalStartedAt = Date.now();
      debugLog.diagnostic({
        layer: 'subagent',
        phase: 'approval_wait_start',
        ...diagnosticContext,
      });
      const decision = await requester({
        toolName,
        risk,
        args: toolArgs,
      });
      debugLog.diagnostic({
        layer: 'subagent',
        phase: 'approval_decision',
        ...diagnosticContext,
        waitMs: Date.now() - approvalStartedAt,
        result: decision.approved ? 'approved' : 'denied',
      });
      if (!decision.approved) {
        output.writeLine('Request denied by user.');
        return { content: '[Command rejected by user]', isError: true, rejected: true };
      }
      output.writeLine('Request approved.');
    } else {
      // MCP call (via `mcp_call` or a direct namespaced name).
      // Skip the prompt when this exact target was already approved in
      // this sub-agent's loop, or when the server's autoApprove list
      // covers it — mirroring the main route's gate so the sub-agent
      // doesn't re-prompt what the user (or config) already allowed.
      const alreadyApproved =
        (!!namespacedTarget && !!subAgentMcpApprovals?.has(namespacedTarget)) ||
        (namespacedTarget ? await isAutoApprovedMCPTarget(argServer, argTool) : false);
      if (!alreadyApproved) {
        output.writeLine('\nRequesting an MCP tool call: awaiting approval…');
        const approvalStartedAt = Date.now();
        debugLog.diagnostic({
          layer: 'subagent',
          phase: 'approval_wait_start',
          ...diagnosticContext,
        });
        // For `mcp_call` surface the namespaced target so the user can
        // make an informed decision (the raw payload includes
        // `server` / `tool` / `arguments`).
        const displayArgs =
          toolName === 'mcp_call'
            ? {
                server: typeof toolArgs?.server === 'string' ? toolArgs.server : '',
                tool: typeof toolArgs?.tool === 'string' ? toolArgs.tool : '',
                arguments: toolArgs?.arguments,
              }
            : toolArgs;
        const decision = await requester({
          toolName,
          risk: 'mcp',
          args: displayArgs,
        });
        debugLog.diagnostic({
          layer: 'subagent',
          phase: 'approval_decision',
          ...diagnosticContext,
          waitMs: Date.now() - approvalStartedAt,
          result: decision.approved ? 'approved' : 'denied',
        });
        if (!decision.approved) {
          output.writeLine('Request denied by user.');
          return { content: '[MCP call rejected by user]', isError: true, rejected: true };
        }
        output.writeLine('Request approved.');
        // Record the approved target so this sub-agent's loop can call
        // the same MCP tool repeatedly without re-prompting, and persist
        // any additional `grantedTools` the user authorised. The
        // dispatcher enforces the ledger via the derived context below.
        // `filterGrantedMCPTools` mirrors the route's verification so
        // entries from unconfigured servers cannot enter the ledger.
        if (namespacedTarget && subAgentMcpApprovals) {
          subAgentMcpApprovals.add(namespacedTarget);
        }
        if (subAgentMcpApprovals && Array.isArray(decision.grantedTools)) {
          for (const granted of await filterGrantedMCPTools(decision.grantedTools)) {
            subAgentMcpApprovals.add(granted);
          }
        }
      }
    }
  }

  let toolResult: ToolCallResult;
  try {
    if (toolName === 'run_command') {
      output.writeLine('\nRequesting a command:');
      toolResult = await command!.execute(toolArgs, nestedProgress, output, context, signal);
    } else if ((toolName === 'mcp_call' || namespacedCall) && subAgentMcpApprovals) {
      const derivedContext: RequestContext = {
        ...(context ?? ({} as RequestContext)),
        mcpApprovals: [...subAgentMcpApprovals],
      };
      toolResult = namespacedCall
        ? ((await tryRunNamespacedMCPCall(
            toolName,
            toolArgs,
            derivedContext,
            signal
          )) as ToolCallResult)
        : await command!.execute(toolArgs, nestedProgress, output, derivedContext, signal);
    } else {
      toolResult = await command!.execute(toolArgs, nestedProgress, output, context, signal);
    }
  } catch (err) {
    debugLog.diagnostic({
      layer: 'subagent',
      phase: isInterruptOrAbort(signal) ? 'abort' : 'error',
      ...diagnosticContext,
      elapsedMs: Date.now() - toolStartedAt,
      error: err,
    });
    throw err;
  }
  debugLog.diagnostic({
    layer: 'subagent',
    phase: 'nested_tool_end',
    ...diagnosticContext,
    elapsedMs: Date.now() - toolStartedAt,
    result: 'completed',
  });
  return toolResult;
}

// Exported for the network-free sub-agent failure-reporting regression checks.
export function formatPriorResultsBlock(priorResults: CompletedSubAgent[]): string {
  // Agents that returned no summary are not "prior results" — they are
  // absences. Listing them under a header that promises trusted sibling
  // context would tell the next agent that work which never happened was
  // already done, and that claim would then be repeated in its own summary.
  const isMissing = (result: CompletedSubAgent): boolean =>
    Boolean(result.failure) || Boolean(result.stopped) || result.content.trim().length === 0;
  const usable = priorResults.filter((result) => !isMissing(result));
  const missing = priorResults.filter(isMissing);

  const sections = usable.map((r) => `### sub-agent "${r.id}"\n${r.content.trim()}`);
  const missingNote =
    missing.length > 0
      ? `\n\n⚠ ${missing.length} earlier sub-agent${missing.length === 1 ? '' : 's'} in this batch returned no summary (${missing
          .map((r) => `"${r.id}"`)
          .join(
            ', '
          )}). That work is missing, not done — do not assume it was covered, and say so if it falls inside your own task.`
      : '';

  return `## Prior sub-agent results\n\nThe following sub-agents in this \`run_subagents\` call completed before you. Their final summaries are included for context — use them, do not re-derive what they already concluded, and continue with your own task as instructed below.${missingNote}\n\n${sections.join(
    '\n\n'
  )}\n\n---\n\n`;
}

async function runSingleAgent(
  agent: Required<SubAgentSpec>,
  config: SubAgentConfig,
  tools: ToolDefinition[],
  baseOutput: ToolOutputSink,
  onProgress?: (message: string) => void,
  context?: RequestContext,
  signal?: AbortSignal,
  skillSummary?: string,
  priorResults?: CompletedSubAgent[],
  checkpoint?: AgentCheckpoint | null,
  resumeFrom?: ResumedRun
): Promise<string> {
  // The agent's model-call number. EVERY iteration of the loop below gets a
  // new one, a re-issued (retried) turn included, so a failed attempt is named
  // by its own number and dropping it can never reach the re-issue. 0 is
  // anything written before the first call. Every write goes through `output`,
  // which stamps it with this number (`withAgentTurn`).
  let turn = resumeFrom?.turn ?? 0;
  const output = withAgentTurn(baseOutput, () => turn);
  const agentOutput = makeAgentSink(output, agent.id);

  // Terminal-status guard: whatever ends this agent — provider error, an
  // unexpected throw from the loop, or a user abort — its bubble must end with
  // a reason instead of stopping mid-log (which is indistinguishable from an
  // empty response in the UI). `writeLine` reaches the UI through the per-agent
  // sink (`writeAgentLine` → `appendSubagentLine` in the chat route), so the
  // line is streamed live *and* saved in the agent's trace on the tool message.
  // Written at most once, so nested failure paths cannot stack notices.
  let terminalNoticeWritten = false;
  const writeTerminalNotice = (reason: string): void => {
    if (terminalNoticeWritten) {
      return;
    }
    terminalNoticeWritten = true;
    agentOutput.notice(`⚠ Sub-agent stopped: ${reason}`, 'error');
  };

  // Create a per-sub-agent working-directory scope so each agent's `cd`
  // commands and relative path resolutions are isolated from the parent
  // and from sibling sub-agents. It STARTS where the parent is now.
  const agentScope = new WorkingDirectoryScope();
  const parentDirectory = getAgentWorkingDirectory(context?.workingDirectoryScope);
  // A resumed agent goes back to the folder it had moved to, if it still exists.
  const startDirectory =
    resumeFrom?.workingDirectory && existsSync(resumeFrom.workingDirectory)
      ? resumeFrom.workingDirectory
      : parentDirectory;
  setAgentWorkingDirectory(agentScope, startDirectory);
  const agentContext: RequestContext = {
    ...(context ?? ({} as RequestContext)),
    workingDirectoryScope: agentScope,
  };

  // Wall-clock instant this sub-agent started. Captured once and reused for the
  // agent's time grounding, its day-resolution system prompt and the
  // elapsed-time telemetry below, so all three agree on the same instant.
  const agentStartDate = new Date();

  // Compose the user-role message. If `share_summaries` is in effect and
  // earlier sub-agents in this call have finished, their summaries are
  // prepended under a `## Prior sub-agent results` header so the current
  // agent can build on sibling work. The agent's own prompt remains
  // authoritative and comes last. A wall-clock header is prepended ahead of
  // both so the agent is grounded in the time this sub-agent started (see
  // buildSubAgentUserMessage for why it lives here rather than in the system
  // prompt).
  //
  // A resumed agent starts from its saved history instead: the system prompt and
  // the original task are already in it, and compaction needs that task message
  // to keep it verbatim.
  const priorBlock =
    priorResults && priorResults.length > 0 ? formatPriorResultsBlock(priorResults) : '';
  const orcPrompt: ChatMessage = resumeFrom
    ? (resumeFrom.messages.find((message) => message.role === 'user') ?? {
        role: 'user',
        content: agent.prompt,
      })
    : {
        role: 'user',
        content: buildSubAgentUserMessage(agent.prompt, priorBlock, agentStartDate, startDirectory),
      };
  const messages: ChatMessage[] = resumeFrom
    ? [...resumeFrom.messages, { role: 'user', content: resumeFrom.resumeMessage }]
    : [
        {
          role: 'system',
          content: buildSubAgentSystemPrompt(skillSummary, context?.citeSources, agentStartDate),
        },
        orcPrompt,
      ];
  // The request carries the tool schemas too, so every measurement of "how
  // full is this agent's window" adds them (tokenised once; the model is read
  // at call time so a mid-turn switch is followed).
  const schemaTokens = createToolSchemaTokenCounter(tools);
  const countInput = (msgs: ChatMessage[]): number =>
    countRequestInputTokens(msgs, config.model, schemaTokens);
  // This agent's own pruning, over its own history. It replaces whatever the
  // parent's context carries, which would edit the PARENT's history.
  const offersPruning = tools.some((tool) => tool.function.name === MANAGE_CONTEXT_TOOL);
  const contextPruning = new ContextPruning({
    messages: () => messages,
    model: () => config.model,
    usedTokens: () => countInput(messages),
    record: (event) => config.recordContextEvent?.(event),
    identity: () => ({
      sessionId: context?.sessionId,
      requestId: context?.requestId,
      agentId: agent.id,
      provider: config.provider,
      windowTokens: config.numCtx,
    }),
  });
  agentContext.contextPruning = contextPruning;

  // Phase 3.4: per-sub-agent MCP approval ledger. Seeded from the
  // sub-agent config's `mcpApprovals` (the chat route copies the
  // parent's per-turn pre-approvals in here when the sub-agent's
  // loop starts). This set is passed to `executeNestedToolCall` so
  // (a) the sub-agent honours pre-approvals the parent collected,
  // and (b) a positive sub-agent approval that grants additional
  // namespaced targets (`grantedTools`) persists for the rest of
  // the sub-agent's loop without re-prompting. The set is local to
  // this sub-agent and never mutates the parent's per-turn ledger.
  const subAgentMcpApprovals = new Set<string>(config.mcpApprovals ?? context?.mcpApprovals ?? []);
  const agentStartedAt = agentStartDate.getTime();
  debugLog.diagnostic({
    layer: 'subagent',
    phase: 'request_start',
    requestId: context?.requestId,
    sessionId: context?.sessionId,
    agentId: agent.id,
    provider: config.provider,
    model: config.model,
    baseUrl: config.baseUrl,
    messageCount: messages.length,
  });

  let finalContent = '';
  // The turn whose text is `finalContent`: the last turn with text, which is
  // not always the last turn (an empty final reply keeps an earlier one).
  let finalTurn: number | undefined;
  const repeatCalls = new RepeatCallGuard();
  // How many times this sub-agent's own auto-compaction has fired. Surfaced
  // in the post-compaction notice so the model can adapt when it repeatedly
  // hits the context limit. Local per sub-agent; not inherited from the parent.
  let subAgentCompactions = resumeFrom?.compactionCount ?? 0;
  // Tool calls this agent has made so far; reported in the budget note.
  let subAgentToolCalls = 0;
  // How many times the reactive context-limit path below has force-compacted
  // this agent's history. Distinct from `subAgentCompactions`, which counts
  // *every* compaction (that one feeds the post-compaction notice text).
  let contextLimitCompactions = 0;
  // Saves the history at the points where it is valid to send to a model again
  // (see `src/services/subagentRuns/store.ts`). Never throws.
  const saveCheckpoint = (): void =>
    checkpoint?.save({
      messages,
      turn,
      workingDirectory: getAgentWorkingDirectory(agentScope),
      compactionCount: subAgentCompactions + contextLimitCompactions,
    });
  saveCheckpoint();
  // Compactions that failed in a row (reset by a success); see
  // SUBAGENT_MAX_COMPACTION_FAILURES.
  let compactionFailureStreak = 0;
  // Tracks consecutive empty assistant replies so the loop can retry them
  // instead of silently returning nothing (see
  // src/services/emptyResponseRecovery.ts — the policy, attempt cap, and
  // nudge wording are shared with the main chat loop).
  const emptyResponseRecovery = new EmptyResponseRecoveryTracker();

  const CIRCUIT_BREAKER_NOTICE =
    '[System: You have already called this exact tool with the same arguments, and nothing since could have changed the result. ' +
    'You appear to be stuck in a loop. Try a fundamentally different approach. ' +
    'If the task is genuinely blocked, summarize what you have discovered so far and return that as your final answer.]';
  const REPEATED_FAILURE_NOTICE =
    `[System: This exact call has already failed ${MAX_IDENTICAL_FAILED_ATTEMPTS} times, so it was not run again. ` +
    'Change the arguments or try a different approach. ' +
    'If the task is genuinely blocked, report the failure in your final answer.]';

  // Transient-retry allowance for the CURRENT turn. It lives OUTSIDE the
  // turn loop because a retry re-enters the loop (`continue`) — a counter
  // declared inside the body would reset itself and retry forever. It is
  // reset by a successful turn, so each turn gets a fresh allowance.
  let transientRetryAttempts = 0;

  // Tell the page how full this agent's context is (the trace header shows
  // it). Called at loop boundaries only — never per chunk — and with the count
  // the caller already has where one exists, so it adds no tokenisation of
  // its own on the common path. `config.numCtx` is read at the moment of the
  // report because a mid-turn model switch changes it in place.
  const reportContext = (usedTokens?: number): void => {
    if (!output.reportAgentContext) {
      return;
    }
    output.reportAgentContext(
      agent.id,
      subAgentContextUsage(usedTokens ?? countInput(messages), config.numCtx)
    );
  };
  let contextReported = false;

  try {
    while (!isInterruptOrAbort(signal)) {
      turn += 1;
      // Pick up a mid-turn model switch before compaction so both this
      // iteration's LLM call and its compaction use the new models.
      await config.refreshModels?.();
      // Pick up any steering messages the user sent to this running
      // sub-agent, at the same boundary. `messages` is passed explicitly
      // since it's local to this call, not part of the shared `config`.
      const messagesBeforeSteer = messages.length;
      await config.applySteerMessages?.(messages, agent.id);
      // The user may be asking for something to be checked again.
      if (messages.length > messagesBeforeSteer) repeatCalls.reset();
      // Safety net before compaction (see the chat route).
      if ((config.autoPruneToolResults ?? true) && config.numCtx > 0) {
        const trigger = computeCompactionTriggerTokens(config.numCtx);
        const used = countInput(messages);
        if (used >= trigger && contextPruning.autoStub(used, trigger) > 0) {
          repeatCalls.reset(); // reading it again is now allowed
        }
      }
      // After SUBAGENT_MAX_COMPACTION_FAILURES failures in a row the agent stops
      // trying: the trigger stays reached, so each iteration would pay for the
      // same failing request again. The streak is reset by any success.
      const compactionLatched = compactionFailureStreak >= SUBAGENT_MAX_COMPACTION_FAILURES;
      const compaction: SubAgentCompactionOutcome = compactionLatched
        ? 'skipped'
        : await autoCompactSubAgentIfNeeded(
            messages,
            config,
            agentOutput,
            agent.id,
            orcPrompt,
            subAgentCompactions + 1,
            signal,
            false,
            countInput
          );
      if (compaction === 'compacted') {
        subAgentCompactions += 1;
        repeatCalls.reset(); // the earlier result may be summarised away
        compactionFailureStreak = 0;
        saveCheckpoint();
      } else if (compaction === 'failed') {
        compactionFailureStreak += 1;
      }
      if (isInterruptOrAbort(signal)) {
        break;
      }
      // The first turn's starting size, and the drop after a compaction. The
      // size before a compaction was reported at the end of the previous turn.
      if (!contextReported || compaction === 'compacted') {
        reportContext();
        contextReported = true;
      }
      // Do not send a request the history is already known to overflow. The
      // window is the user's own limit (or the one the provider taught us), and
      // when the compaction that should have brought the history under it has
      // failed or been given up on, the request would only be rejected — and
      // the rejection would hide the real reason, which is the failed compaction.
      if ((compaction === 'failed' || compactionLatched) && config.numCtx > 0) {
        const historyTokens = countInput(messages);
        if (historyTokens > config.numCtx) {
          throw new Error(
            `The history is about ${historyTokens.toLocaleString('en-AU')} tokens, over the ` +
              `${config.numCtx.toLocaleString('en-AU')}-token context window, and compaction ` +
              `${compactionFailureStreak > 0 ? `has failed ${compactionFailureStreak} time(s) in a row` : 'failed'}, ` +
              `so the request was not sent.`
          );
        }
      }

      onProgress?.(`Sub-agent ${agent.id}: thinking`);

      // Live t/s meter so the web UI can show the sub-agent's generation
      // speed in the status bar. Same shared policy as the main loop: the
      // clock rebaselines at the first token-bearing chunk (excluding model
      // load and prompt processing), and the rate freezes instead of decaying
      // while the model streams unobservable tokens such as tool-call
      // arguments. See src/services/tokenThroughput.ts.
      const liveMeter = new LiveThroughputMeter(config.model, TPS_STATUS_MIN_INTERVAL_MS);

      const subAgentContext: LlmRequestContext = buildLlmRequestContext({
        ...(config.provider ? { provider: config.provider } : {}),
        ...(config.apiKey ? { apiKey: config.apiKey } : {}),
        baseUrl: config.baseUrl,
        ...(context?.requestId ? { requestId: context.requestId } : {}),
      });

      const turnStartedAt = Date.now();
      let chunkCount = 0;
      let lastChunkAt = turnStartedAt;
      // The number of characters THIS turn has written to the sink through
      // `writeAgentChunk`. The branches that re-issue a turn call
      // `clearAgentContent`, which drops this turn's thinking and text steps
      // (the turn number comes from `withAgentTurn`); 0 means the turn
      // streamed nothing and there is nothing to drop.
      let turnChunkChars = 0;
      // Write one streamed chunk to the sink AND count it. The count has to
      // match EXACTLY what the sink appended: the chat route only appends a
      // NON-EMPTY chunk, so only those count — and a sink that does not
      // stream chunks at all has nothing to clear, so it counts nothing.
      //
      // The chunk is cleaned HERE, before it is written and counted, so the
      // live trace matches the saved one and the count stays exact. Special
      // tokens are stripped when the `stripSpecialTokens` setting is on (read
      // once per turn, as the main loop does once per call); nothing else is
      // removed — a word a model streams as a chunk of its own is kept.
      const stripTokens = isSpecialTokenStrippingEnabled();
      const writeTurnChunk = (type: 'thinking' | 'content', rawText: string): void => {
        const text = maybeStripSpecialTokens(rawText, stripTokens);
        if (!text) {
          return;
        }
        output.writeAgentChunk?.(agent.id, type, text);
        if (output.writeAgentChunk) {
          turnChunkChars += text.length;
        }
      };
      // Drop the text THIS turn streamed, so the turn that is re-issued does
      // not show it (and persist it) a second time. Only this turn's thinking
      // and text go: the agent's EARLIER turns — which are never re-streamed —
      // and this turn's notices survive.
      //
      // `clearAgentContent` is OPTIONAL: a sink that streams chunks but
      // cannot clear them would silently re-duplicate the text, so that case
      // is logged instead of passing unnoticed.
      const clearTurnOutput = (phase: DiagnosticPhase): void => {
        if (turnChunkChars === 0) {
          // The turn streamed nothing, so there is nothing to drop: the
          // agent's text is left exactly as it is.
          return;
        }
        if (!output.clearAgentContent) {
          if (output.writeAgentChunk) {
            debugLog.diagnostic({
              layer: 'subagent',
              phase,
              requestId: context?.requestId,
              sessionId: context?.sessionId,
              agentId: agent.id,
              provider: config.provider,
              model: config.model,
              baseUrl: config.baseUrl,
              result: 'clear_unsupported',
              droppedChars: turnChunkChars,
            });
          }
          return;
        }
        output.clearAgentContent(agent.id, turnChunkChars);
      };
      debugLog.diagnostic({
        layer: 'subagent',
        phase: 'model_request_start',
        requestId: context?.requestId,
        sessionId: context?.sessionId,
        agentId: agent.id,
        provider: config.provider,
        model: config.model,
        baseUrl: config.baseUrl,
        elapsedMs: turnStartedAt - agentStartedAt,
        messageCount: messages.length,
        toolCallCount: messages.reduce(
          (total, message) => total + (message.tool_calls?.length ?? 0),
          0
        ),
      });
      const stallTimer = setInterval(() => {
        const now = Date.now();
        debugLog.diagnostic({
          layer: 'subagent',
          phase: 'model_wait',
          requestId: context?.requestId,
          sessionId: context?.sessionId,
          agentId: agent.id,
          provider: config.provider,
          model: config.model,
          baseUrl: config.baseUrl,
          elapsedMs: now - turnStartedAt,
          sinceLastChunkMs: now - lastChunkAt,
          chunkCount,
          messageCount: messages.length,
        });
      }, SUBAGENT_STALL_LOG_INTERVAL_MS);

      let response: Awaited<ReturnType<typeof sendLlmChat>>;
      try {
        response = await sendLlmChat(
          subAgentContext,
          {
            model: config.model,
            messages,
            tools,
            numCtx: config.numCtx,
            ...(config.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: config.reasoningEffort }),
          },
          (chunk) => {
            const now = Date.now();
            chunkCount += 1;
            lastChunkAt = now;
            if (chunkCount === 1) {
              debugLog.diagnostic({
                layer: 'subagent',
                phase: 'model_first_chunk',
                requestId: context?.requestId,
                sessionId: context?.sessionId,
                agentId: agent.id,
                provider: config.provider,
                model: config.model,
                baseUrl: config.baseUrl,
                elapsedMs: now - turnStartedAt,
              });
            }
            if (chunk.message?.thinking) {
              writeTurnChunk('thinking', chunk.message.thinking);
              liveMeter.onText(chunk.message.thinking);
            }
            if (chunk.message?.content) {
              writeTurnChunk('content', chunk.message.content);
              liveMeter.onText(chunk.message.content);
            }

            // The meter self-throttles (min interval), self-gates (only when
            // new tokens arrived) and requires a minimum measurement window —
            // see tokenThroughput.ts. Tool-call argument JSON is deliberately
            // not counted (it surfaces retroactively with no timestamp).
            liveMeter.maybeReport((tps) => {
              output.reportTps?.(tps);
            });
          },
          undefined,
          signal
        );
      } catch (err) {
        debugLog.diagnostic({
          layer: 'subagent',
          phase: isInterruptOrAbort(signal) ? 'abort' : 'error',
          requestId: context?.requestId,
          sessionId: context?.sessionId,
          agentId: agent.id,
          provider: config.provider,
          model: config.model,
          baseUrl: config.baseUrl,
          elapsedMs: Date.now() - turnStartedAt,
          sinceLastChunkMs: Date.now() - lastChunkAt,
          chunkCount,
          error: err,
        });

        if (isInterruptOrAbort(signal)) {
          writeTerminalNotice('interrupted by user');
          throw err;
        }

        const apiMessage = await describeLlmFailure(subAgentContext, err);

        // ── Reactive context-limit recovery (route-400 parity) ──────────
        // A sub-agent's own LLM call is the one place a provider 400 that
        // names the real context cap can surface *without the chat route ever
        // seeing it* (the route's reactive branch only inspects errors from
        // the main loop's calls). The proactive probe cannot cover providers
        // that hide the cap in an unrecognised field, nor a model that was
        // unloaded when it was probed — so learn from the rejection itself:
        // record the cap, force one compaction, retry the same turn. Nothing
        // has been appended to `messages` on this path, so the retry cannot
        // violate the assistant/tool_call ordering contract.
        // NEEDS CLARIFICATION: a numberless message (for example "invalid params,
        // context window exceeds limit") gets the forced compaction and the
        // retry, but teaches no cap. The phrasing list is in llmContextLimit.ts
        // and is widened only from a logged occurrence (CONFIRMATIONS C-005).
        const verdict = classifyContextLimitError(apiMessage);
        if (
          verdict.kind !== 'none' &&
          contextLimitCompactions < MAX_CONTEXT_LIMIT_FORCED_COMPACT_ATTEMPTS
        ) {
          contextLimitCompactions += 1;
          if (verdict.kind === 'learn') {
            adoptDiscoveredContextLimit(config, verdict.cap);
          }
          debugLog.diagnostic({
            layer: 'subagent',
            phase: 'context_limit_recovery',
            requestId: context?.requestId,
            sessionId: context?.sessionId,
            agentId: agent.id,
            provider: config.provider,
            model: config.model,
            baseUrl: config.baseUrl,
            attempt: contextLimitCompactions,
            discoveredCap: verdict.kind === 'learn' ? verdict.cap : null,
            recovery: verdict.kind === 'learn' ? 'learn_and_compact' : 'compact_and_retry',
            numCtxAfter: config.numCtx,
            messageCount: messages.length,
          });

          const forced = await autoCompactSubAgentIfNeeded(
            messages,
            config,
            agentOutput,
            agent.id,
            orcPrompt,
            subAgentCompactions + 1,
            signal,
            true,
            countInput
          );

          if (forced === 'compacted') {
            subAgentCompactions += 1;
            repeatCalls.reset(); // the earlier result may be summarised away
            compactionFailureStreak = 0;
            saveCheckpoint();
            reportContext();
            // The failed attempt's streamed text has to go BEFORE the
            // marker, exactly as in the transient branch below: the re-issued
            // turn streams the same text again, so without the clear the
            // agent's trace (and the one saved on the tool message) would
            // show it twice. The marker is written AFTER the clear so it
            // survives it: the user must still see WHY the turn is being
            // re-issued.
            clearTurnOutput('context_limit_recovery');
            agentOutput.writeLine('↻ Retrying this turn on the compacted history.');
            continue;
          }

          if (forced === 'failed') {
            compactionFailureStreak += 1;
          }
          agentOutput.notice(
            forced === 'failed'
              ? '⚠ Compaction failed, so this turn cannot be retried.'
              : '⚠ The history is too short to compact, so this turn cannot be retried.',
            'warning'
          );
        }

        // ── Transient provider failure: re-issue the SAME turn ──────────────
        // A gateway 500 (the `ref:` uuid in the message is the gateway's
        // request id) is transient, and the turn is RE-ISSUED rather than
        // killing the agent: nothing has been appended to `messages` on this
        // path — the assistant message is appended only after the call
        // returns — so the retry cannot violate the assistant/tool_call
        // ordering contract. The context-limit branch above keeps priority
        // because it is smarter than a plain retry: it compacts first.
        //
        // The counter is per TURN: a successful turn resets it, so a long
        // agent survives a blip on any single turn, but no turn retries
        // forever.
        if (
          !isInterruptOrAbort(signal) &&
          transientRetryAttempts + 1 < SUBAGENT_TRANSIENT_RETRY_ATTEMPTS &&
          isRetryableError(err)
        ) {
          transientRetryAttempts += 1;
          const status = retryableErrorStatus(err);
          // Drop the failed attempt's OUTPUT before the marker is written: the
          // chunks that already streamed belong to the attempt that just died,
          // and the re-issued turn will stream the same text again — without
          // this the agent's trace (and the one saved on the tool message)
          // would show it twice. Only THIS turn's thinking and text go (by
          // turn number), so the text of the agent's earlier turns — which is
          // not re-streamed — stays where it is. The marker is a notice and
          // notices are never dropped; it is written after the clear all the
          // same, so it reads after what it explains. The chunks go to the
          // stamped sink, not `agentOutput` (`makeAgentSink` does not
          // forward `writeAgentChunk`).
          clearTurnOutput('transient_retry');
          agentOutput.writeLine(
            `↻ Provider error${status === null ? '' : ` (${status})`} — retrying this turn ` +
              `(attempt ${transientRetryAttempts + 1}/${SUBAGENT_TRANSIENT_RETRY_ATTEMPTS}).`
          );
          debugLog.diagnostic({
            layer: 'subagent',
            phase: 'transient_retry',
            requestId: context?.requestId,
            sessionId: context?.sessionId,
            agentId: agent.id,
            provider: config.provider,
            model: config.model,
            baseUrl: config.baseUrl,
            attempt: transientRetryAttempts,
            maxAttempts: SUBAGENT_TRANSIENT_RETRY_ATTEMPTS,
            status,
            error: err,
          });
          const delayMs = Math.min(
            SUBAGENT_TRANSIENT_RETRY_MAX_DELAY_MS,
            SUBAGENT_TRANSIENT_RETRY_BASE_DELAY_MS * 2 ** (transientRetryAttempts - 1)
          );
          // `abortableSleep` resolves TRUE when the wait was interrupted by
          // the abort signal and FALSE when the full delay elapsed.
          const abortedDuringWait = await abortableSleep(delayMs, signal);
          if (!abortedDuringWait) {
            // The turn is re-issued from the top of the loop: the per-turn
            // accumulators (`chunkCount`, `turnStartedAt`, `lastChunkAt`) are
            // re-declared inside the loop body, so the failed attempt leaves
            // nothing behind.
            continue;
          }
          // The wait was aborted — the user cancelled. Fall through to the
          // failure path rather than starting another request.
          agentOutput.notice('⚠ The retry was cancelled.', 'warning');
        }

        const retryNote =
          transientRetryAttempts > 0
            ? ` (the turn was retried ${transientRetryAttempts} time(s) after a transient provider error and still failed)`
            : '';
        writeTerminalNotice(apiMessage + retryNote);
        throw transientRetryAttempts > 0
          ? new Error(`${apiMessage}${retryNote}`, { cause: err })
          : err;
      } finally {
        clearInterval(stallTimer);
      }

      // The turn succeeded: the next turn gets a fresh transient-retry
      // allowance.
      transientRetryAttempts = 0;

      debugLog.diagnostic({
        layer: 'subagent',
        phase: 'model_complete',
        requestId: context?.requestId,
        sessionId: context?.sessionId,
        agentId: agent.id,
        provider: config.provider,
        model: config.model,
        baseUrl: config.baseUrl,
        elapsedMs: Date.now() - turnStartedAt,
        sinceLastChunkMs: Date.now() - lastChunkAt,
        chunkCount,
        result: chunkCount > 0 ? 'streamed' : 'no_chunks',
      });

      const assistantMessage = sanitizeChatMessage(response.message, { stripTokens });

      if (assistantMessage.content.trim().length > 0) {
        finalContent = assistantMessage.content.trim();
        finalTurn = turn;
      }

      if (!assistantMessage.tool_calls || assistantMessage.tool_calls.length === 0) {
        // Empty-response recovery (parity with the main chat loop): an
        // assistant reply with no meaningful text is retried with a shared
        // synthetic nudge instead of silently ending the agent. The empty
        // assistant message is still pushed first so the model observes its
        // own empty turn, exactly like the main loop. Once the attempt cap
        // is exhausted the empty reply is accepted as final, and the tool
        // reports the agent as having returned NO summary (see
        // `formatAgentFailure`) rather than quietly substituting a
        // placeholder that could be mistaken for a completed report.
        if (
          !hasMeaningfulAssistantContent(assistantMessage) &&
          emptyResponseRecovery.shouldRecover()
        ) {
          emptyResponseRecovery.recordAttempt();
          debugLog.diagnostic({
            layer: 'subagent',
            phase: 'empty_response_recovery',
            requestId: context?.requestId,
            sessionId: context?.sessionId,
            agentId: agent.id,
            attempt: emptyResponseRecovery.attemptsUsed,
            maxAttempts: MAX_EMPTY_RESPONSE_RECOVERY_ATTEMPTS,
          });
          agentOutput.notice(
            `[empty response #${emptyResponseRecovery.attemptsUsed}/${MAX_EMPTY_RESPONSE_RECOVERY_ATTEMPTS}] retrying with a tool-call nudge`,
            'warning'
          );
          // The nudge names the tools this agent was actually given (the
          // same array the request carries), so the next call is inside the
          // request's tool list — a call whose name is not in that list
          // never runs, and a model that cannot see the names invents one.
          messages.push(
            assistantMessage,
            buildEmptyResponseRecoveryNudge(tools.map((tool) => tool.function.name))
          );
          continue;
        }
        messages.push(assistantMessage);
        saveCheckpoint();
        onProgress?.(`Sub-agent ${agent.id}: completed`);
        break;
      }

      // A tool-call turn is productive regardless of its text — reset the
      // empty-response streak (mirrors the main loop's reset on its
      // tool-call path in src/app/api/chat/route.ts).
      emptyResponseRecovery.reset();

      // Collect every tool response before appending anything. This keeps the
      // assistant message and its matching tool messages contiguous in history,
      // satisfying the OpenAI message-ordering contract.
      const toolResults: ChatMessage[] = [];

      for (const [callIndex, toolCall] of assistantMessage.tool_calls.entries()) {
        if (isInterruptOrAbort(signal)) {
          break;
        }

        onProgress?.(`Sub-agent ${agent.id}: ${toolCall.function.name}`);

        // The tool's card in the agent's trace. Its key is made here, not
        // taken from the provider: an older Ollama sends no call id, and
        // providers reuse ids across turns, but a turn number and the call's
        // place in that turn's list name exactly one card. Every line the
        // call writes (approval, progress, a command's header and exit) goes
        // through `callOutput` onto the card, and the card is finished below
        // on EVERY path, so a reload never shows a card that seems to run on.
        const cardKey = `${turn}.${callIndex}`;
        output.startAgentTool?.(
          agent.id,
          cardKey,
          toolCall.function.name,
          argumentsText(toolCall.function.arguments)
        );
        const callOutput = makeAgentSink(output, agent.id, { nestedCallId: cardKey });

        let toolResult: ToolCallResult;
        contextPruning.noteCall(toolCall.function.name, toolCall.function.arguments);
        if (repeatCalls.refuses(toolCall.function.name, toolCall.function.arguments)) {
          // The model is repeating an identical tool call. We must still emit a
          // tool response for this tool_call_id to keep the OpenAI message ordering
          // contract valid; use the circuit-breaker notice as the tool result.
          const notice = repeatCalls.failedTooOften(
            toolCall.function.name,
            toolCall.function.arguments
          )
            ? REPEATED_FAILURE_NOTICE
            : CIRCUIT_BREAKER_NOTICE;
          toolResult = { content: notice, isError: true };
        } else {
          try {
            toolResult = await executeNestedToolCall(
              agent.id,
              toolCall,
              callOutput,
              onProgress,
              // This agent's OWN window and history, read when the tool runs.
              // `agentContext.numCtx` is the parent's and would be wrong here.
              {
                ...agentContext,
                contextUsage: () => ({
                  windowTokens: config.numCtx,
                  // The assistant message and the results already collected
                  // in this batch are not in `messages` yet.
                  usedTokens:
                    countInput(messages) +
                    countInFlightBatchTokens(config.model, assistantMessage, toolResults),
                }),
              },
              signal,
              subAgentMcpApprovals
            );
          } catch (err) {
            const errorContent = err instanceof Error ? err.message : String(err);
            toolResult = { content: `[Sub-agent tool error: ${errorContent}]`, isError: true };
          }
          if (toolResult.isError && !toolResult.rejected) {
            repeatCalls.recordFailure(toolCall.function.name, toolCall.function.arguments);
          }
        }

        const toolMessage = sanitizeChatMessage(
          {
            role: 'tool',
            content: toolResult.content,
            tool_call_id: toolCall.id,
            ...(toolResult.images ? { images: toolResult.images } : {}),
          },
          { stripTokens }
        );
        toolResults.push(toolMessage);
        // The card shows what the agent's model read: the cleaned result.
        // Images are counted, never copied into the trace.
        output.finishAgentTool?.(agent.id, cardKey, {
          text: toolMessage.content,
          isError: toolResult.isError === true,
          ...(toolResult.images?.length ? { images: toolResult.images.length } : {}),
        });
      }

      // Push the assistant message and all of its tool responses as an atomic
      // block so no other message can be inserted between them.
      // If the loop was interrupted (e.g. abort signal), some tool_calls may not
      // have a collected result. Synthesize error responses for any missing ids
      // so the OpenAI message-ordering contract is always satisfied.
      const respondedToolIds = new Set(toolResults.map((m) => m.tool_call_id));
      for (const tc of assistantMessage.tool_calls) {
        if (!respondedToolIds.has(tc.id)) {
          toolResults.push(
            sanitizeChatMessage({
              role: 'tool',
              content:
                '[Tool response missing: the tool call was interrupted before a result was produced.]',
              tool_call_id: tc.id,
            })
          );
        }
      }
      // Budget note on the block's last tool result: LLM-only, folded into the
      // text by `toWireMessages` (see services/budgetNote.ts).
      subAgentToolCalls += assistantMessage.tool_calls.length;
      // Counted BEFORE the budget note is attached, as before: the note is
      // folded into the wire text later and is not part of this estimate.
      const usedAfterTurn =
        config.numCtx > 0 || output.reportAgentContext
          ? countInput([...messages, assistantMessage, ...toolResults])
          : 0;
      if (config.numCtx > 0) {
        attachBudgetNote(
          toolResults,
          formatBudgetNote({
            triggerTokens: computeCompactionTriggerTokens(config.numCtx),
            usedTokens: usedAfterTurn,
            compactions: subAgentCompactions,
            toolCalls: subAgentToolCalls,
            elapsedMs: Date.now() - agentStartedAt,
            reclaimableTokens:
              offersPruning &&
              usedAfterTurn >=
                computeCompactionTriggerTokens(config.numCtx) * BUDGET_NOTE_RECLAIM_FROM_RATIO
                ? contextPruning.reclaimable()
                : 0,
          })
        );
      }
      messages.push(assistantMessage, ...toolResults);
      saveCheckpoint();
      reportContext(usedAfterTurn);
    }
    // The trace marks the turn the report came from, so the page can show it
    // as the final report. Only an agent that FINISHED has one: a stopped
    // batch, or an agent that returned no text, keeps its trace unmarked.
    if (finalContent && finalTurn !== undefined && !isInterruptOrAbort(signal)) {
      output.markAgentFinal?.(agent.id, finalTurn);
    }
    return finalContent;
  } catch (err) {
    debugLog.diagnostic({
      layer: 'subagent',
      phase: isInterruptOrAbort(signal) ? 'abort' : 'error',
      requestId: context?.requestId,
      sessionId: context?.sessionId,
      agentId: agent.id,
      elapsedMs: Date.now() - agentStartedAt,
      error: err,
    });
    // Any throw that reached this level bypassed the per-turn handler above
    // (or was re-thrown by it), so guarantee the bubble still ends with a
    // reason rather than mid-stream text.
    writeTerminalNotice(isInterruptOrAbort(signal) ? 'interrupted by user' : errorMessageOf(err));
    throw err;
  } finally {
    debugLog.diagnostic({
      layer: 'subagent',
      phase: 'cleanup',
      requestId: context?.requestId,
      sessionId: context?.sessionId,
      agentId: agent.id,
      elapsedMs: Date.now() - agentStartedAt,
      result: isInterruptOrAbort(signal) ? 'interrupted' : finalContent ? 'completed' : 'empty',
    });
  }
}

const SUB_AGENT_RUNTIME_ERROR =
  '[run_subagents error: sub-agent runtime is not configured. ' +
  'Ensure a valid RequestContext with subAgent config is provided.]';

/** One agent for a batch to run, with the saved run it continues if it is a resume. */
interface AgentEntry {
  agent: Required<SubAgentSpec>;
  resume?: ResumedRun;
}

/** Where saved runs live. Resolved on first use so importing this file opens no database. */
async function defaultRunStore(): Promise<SubagentRunStore | null> {
  const { getSubagentRunStore } = await import('@/services/history');
  return getSubagentRunStore();
}

export class SubAgentTool implements IToolCommand {
  constructor(
    private readonly resolveRunStore: () => Promise<SubagentRunStore | null> = defaultRunStore
  ) {}

  /** A saved run for one agent. Needs a conversation to belong to; null without one. */
  private async openCheckpoint(
    context: RequestContext | undefined,
    agentId: string
  ): Promise<AgentCheckpoint | null> {
    if (context?.sessionId === undefined) return null;
    try {
      return openAgentCheckpoint(await this.resolveRunStore(), {
        sessionId: context.sessionId,
        parentToolCallId: context.toolCallId ?? '',
        agentId,
      });
    } catch {
      return null;
    }
  }

  async execute(
    args: ToolCallArguments,
    onProgress?: (message: string) => void,
    output: ToolOutputSink = noopToolOutputSink,
    context?: RequestContext,
    signal?: AbortSignal
  ): Promise<ToolCallResult> {
    const subAgentArgs = args as SubAgentToolArgs;
    const validationError =
      validateAgentSpecs(subAgentArgs.agents) ??
      validateShareSummaries(subAgentArgs.share_summaries);
    if (validationError) {
      return { content: validationError };
    }

    // Canonicalise the batch's agent ids ONCE, here, and refuse a batch
    // whose ids would merge two agents into one bucket (see
    // `prepareAgentBatch`).
    const preparedBatch = prepareAgentBatch(subAgentArgs.agents as Required<SubAgentSpec>[]);
    if (preparedBatch.error) {
      return { content: preparedBatch.error };
    }

    const config = context?.subAgent;
    if (
      !config ||
      !config.baseUrl ||
      !config.model ||
      config.numCtx <= 0 ||
      config.tools.length === 0
    ) {
      return { content: SUB_AGENT_RUNTIME_ERROR };
    }

    const shareSummaries = subAgentArgs.share_summaries !== false;
    return this.runBatch(
      preparedBatch.agents.map((agent) => ({ agent })),
      shareSummaries,
      config,
      output,
      onProgress,
      context,
      signal
    );
  }

  /**
   * Continues a saved run (a stopped or failed agent) under its own handle.
   * Runs through the same batch runner as `run_subagents`, so approvals, traces
   * and the report format are the same.
   */
  async resume(
    args: ToolCallArguments,
    onProgress?: (message: string) => void,
    output: ToolOutputSink = noopToolOutputSink,
    context?: RequestContext,
    signal?: AbortSignal
  ): Promise<ToolCallResult> {
    const { handle, instruction } = args as { handle?: unknown; instruction?: unknown };
    if (typeof handle !== 'string' || handle.trim().length === 0) {
      return { content: '[resume_subagent error: "handle" is required (e.g. "sa_3fa91c0b72de").]' };
    }
    if (instruction !== undefined && typeof instruction !== 'string') {
      return { content: '[resume_subagent error: "instruction" must be a string.]' };
    }
    const config = context?.subAgent;
    if (
      !config ||
      !config.baseUrl ||
      !config.model ||
      config.numCtx <= 0 ||
      config.tools.length === 0
    ) {
      return { content: SUB_AGENT_RUNTIME_ERROR };
    }
    if (context?.sessionId === undefined) {
      return {
        content:
          '[resume_subagent error: saved runs belong to a conversation, and this call has none.]',
      };
    }
    const store = await this.resolveRunStore().catch(() => null);
    const record = store?.get(handle.trim(), context.sessionId) ?? null;
    if (!record) {
      return {
        content:
          `[resume_subagent error: no saved run "${handle.trim()}" in this conversation. ` +
          `Use the handle exactly as a stopped or failed run_subagents result printed it.]`,
      };
    }
    if (record.status === 'completed') {
      return {
        content:
          `[resume_subagent error: run "${record.handle}" already finished. ` +
          `Start new work with run_subagents instead.]`,
      };
    }
    if (isRunActive(record.handle)) {
      return { content: `[resume_subagent error: run "${record.handle}" is still running.]` };
    }
    const resume: ResumedRun = {
      handle: record.handle,
      messages: record.messages,
      turn: record.turn,
      workingDirectory: record.workingDirectory,
      compactionCount: record.compactionCount,
      resumeMessage: buildResumeMessage({
        status: record.status === 'failed' ? 'failed' : 'stopped',
        failure: record.failure,
        instruction,
      }),
    };
    return this.runBatch(
      [{ agent: { id: record.agentId, prompt: '' }, resume }],
      false,
      config,
      output,
      onProgress,
      context,
      signal
    );
  }

  /** Reopens a saved run's checkpoint for a resume; null when saving is unavailable. */
  private async reopenCheckpoint(handle: string): Promise<AgentCheckpoint | null> {
    try {
      return resumeAgentCheckpoint(await this.resolveRunStore(), handle);
    } catch {
      return null;
    }
  }

  /** Runs the agents one after another and formats the combined report. */
  private async runBatch(
    entries: AgentEntry[],
    shareSummaries: boolean,
    config: SubAgentConfig,
    output: ToolOutputSink,
    onProgress: ((message: string) => void) | undefined,
    context: RequestContext | undefined,
    signal: AbortSignal | undefined
  ): Promise<ToolCallResult> {
    const results: CompletedSubAgent[] = [];

    // Compute skill summary for sub-agent inheritance
    let skillSummary: string | undefined;
    try {
      const allSkills = discoverSkills();
      const skillState = loadSkillState();
      const enabledSkills = getEnabledSkills(allSkills, skillState);
      if (enabledSkills.length > 0) {
        const alwaysApply = enabledSkills.filter((s) => s.alwaysApply);
        const autoInvoke = enabledSkills.filter((s) => s.autoInvoke && !s.alwaysApply);
        const parts: string[] = [];
        if (alwaysApply.length > 0) {
          parts.push(
            `Always active:\n${alwaysApply.map((s) => `- ${s.name}: ${s.description}`).join('\n')}`
          );
        }
        if (autoInvoke.length > 0) {
          parts.push(
            `Available on demand:\n${autoInvoke
              .map((s) => `- ${s.name}: ${s.description}`)
              .join('\n')}`
          );
        }
        if (parts.length > 0) skillSummary = parts.join('\n\n');
      }
    } catch {
      // Best-effort; leave skillSummary undefined
    }

    // `share_summaries` defaults to true; opt out by passing
    // `share_summaries: false` when each sub-agent's work must be
    // truly independent. When in effect, the next agent's user message
    // is prefixed with the completed summaries of earlier agents in
    // this same `run_subagents` call.
    for (const { agent, resume } of entries) {
      if (isInterruptOrAbort(signal)) {
        break;
      }

      const dispatchStartedAt = Date.now();
      debugLog.diagnostic({
        layer: 'subagent',
        phase: 'request_start',
        requestId: context?.requestId,
        sessionId: context?.sessionId,
        agentId: agent.id,
        provider: config.provider,
        model: config.model,
        baseUrl: config.baseUrl,
        result: 'dispatch',
      });

      const checkpoint = resume
        ? await this.reopenCheckpoint(resume.handle)
        : await this.openCheckpoint(context, agent.id);
      const handle = checkpoint?.handle;
      try {
        const content = await runSingleAgent(
          agent,
          config,
          config.tools,
          output,
          onProgress,
          context,
          signal,
          skillSummary,
          shareSummaries ? results : undefined,
          checkpoint,
          resume
        );
        // An agent that ends with no text produced nothing usable. Recording it
        // as a failure makes it loud (leading banner + per-agent notice) instead
        // of a placeholder line buried inside a multi-thousand-token tool result.
        if (isInterruptOrAbort(signal)) {
          // Stopped between turns: the loop returned normally with whatever
          // text it had, which is not a report.
          results.push({ id: agent.id, content: '', stopped: true, handle });
          checkpoint?.finish('stopped');
        } else if (content.trim().length === 0) {
          const failure = `the model returned no text response (${MAX_EMPTY_RESPONSE_RECOVERY_ATTEMPTS} empty-response recovery attempts were exhausted)`;
          results.push({ id: agent.id, content: '', failure, handle });
          checkpoint?.finish('failed', failure);
        } else {
          results.push({ id: agent.id, content, handle });
          checkpoint?.finish('completed');
        }
        debugLog.diagnostic({
          layer: 'subagent',
          phase: 'cleanup',
          requestId: context?.requestId,
          sessionId: context?.sessionId,
          agentId: agent.id,
          elapsedMs: Date.now() - dispatchStartedAt,
          result: 'completed',
        });
      } catch (err) {
        const failureMessage = err instanceof Error ? err.message : String(err);
        if (isInterruptOrAbort(signal)) {
          results.push({ id: agent.id, content: '', stopped: true, handle });
          checkpoint?.finish('stopped');
        } else {
          results.push({ id: agent.id, content: '', failure: failureMessage, handle });
          checkpoint?.finish('failed', failureMessage);
        }
        debugLog.diagnostic({
          layer: 'subagent',
          phase: isInterruptOrAbort(signal) ? 'abort' : 'error',
          requestId: context?.requestId,
          sessionId: context?.sessionId,
          agentId: agent.id,
          elapsedMs: Date.now() - dispatchStartedAt,
          error: err,
        });
      }
    }

    const interrupted = isInterruptOrAbort(signal);
    const notStarted = interrupted ? entries.slice(results.length).map((e) => e.agent.id) : [];
    const savedRuns = results.flatMap((result) =>
      result.handle && (result.stopped || result.failure)
        ? [
            {
              agentId: result.id,
              handle: result.handle,
              status: result.stopped ? ('stopped' as const) : ('failed' as const),
            },
          ]
        : []
    );
    return {
      content: formatCombinedResults(results, interrupted, notStarted),
      ...(savedRuns.length > 0 ? { savedRuns } : {}),
    };
  }
}

export function getToolPrompt(): string {
  const schema = subAgentToolSchema;
  const agentItems = schema.parameters.properties.agents?.items as
    | { properties?: Record<string, { description?: string }> }
    | undefined;
  const agentProps = agentItems?.properties ?? {};
  const shareSummariesDescription =
    schema.parameters.properties.share_summaries?.description ?? SHARED_SUMMARIES_GUIDANCE;
  const params = `agents: Array<{ id: string, prompt: string }>, share_summaries?: boolean`;
  return (
    `3. ${schema.name}(${params})\n` +
    `   ${schema.description}\n\n` +
    `   - agents[].id: ${agentProps.id?.description ?? ''}\n` +
    `   - agents[].prompt: ${agentProps.prompt?.description ?? ''}\n` +
    `   - share_summaries: ${shareSummariesDescription}\n` +
    `   - batching: one call with several agents beats several calls — agents run in list order, later agents receive earlier summaries unless share_summaries is false`
  );
}
