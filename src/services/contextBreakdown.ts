/**
 * Context-window breakdown — the numbers behind the StatusBar popover.
 *
 * SERVER-ONLY. The static slices (system prompt, skills, tool schemas) are
 * known only to the server; the client receives the finished snapshot on the
 * `done` SSE event and from `GET /api/sessions/[id]`, and renders it.
 *
 * Two layers, deliberately separate so the arithmetic is testable without the
 * tokenizer or the filesystem:
 *   - {@link buildContextBreakdown}: PURE normalisation — takes the slice
 *     token counts plus the authoritative `usedTokens` and the window, and
 *     produces a snapshot that reconciles (see `types/contextBreakdown.ts`).
 *   - {@link computeTurnContextBreakdown}: measures the slices with the
 *     calibrated tokenizer and hands them to the pure layer. The chat route
 *     calls this once per completed turn, when every ingredient (system
 *     prompt, merged tools, conversation) is in scope.
 *
 * Why the reconciliation matters: `usedTokens` is the provider's own prompt
 * count (it includes its chat-template framing) while the slices are local
 * estimates. They almost never match exactly, so the snapshot either scales
 * the slices down to fit (estimates that overshoot) or puts the difference in
 * `other` (estimates that undershoot). Without that, a popover's rows would
 * sum to something other than its headline, which is the one thing every
 * comparable tool gets wrong.
 */

import type { ChatMessage } from '@/services/llm';

import {
  CONTEXT_SLICE_KEYS,
  type ContextBreakdown,
  type ContextSlice,
  type ContextSliceKey,
  isContextBreakdown,
} from '@/types/contextBreakdown';

import { computeCompactionReserveTokens, computeCompactionTriggerTokens } from './compact/budget';
import {
  buildAlwaysApplyPrompt,
  buildAvailableSkillsSummary,
  getCachedSkills,
  getEnabledSkills,
  loadSkillState,
} from './skillManager';
import { countCalibratedTextTokens, countMessagesTokens } from './tokenizer';

/** The measured token counts of each slice, before reconciliation. */
export interface ContextBreakdownParts {
  messages: number;
  systemPrompt: number;
  skills: number;
  systemTools: number;
  mcpTools: number;
}

/** Anything shaped like a tool definition (native Ollama tool or MCP ToolDefinition). */
export interface ContextToolLike {
  function: {
    name: string;
  };
}

/** The prefix `buildNamespacedName` gives every MCP tool (`src/mcp/schemaAdapter.ts`). */
const MCP_TOOL_PREFIX = 'mcp__';

/**
 * Split the merged tool list the request actually sent into the native tool
 * definitions and the MCP ones, so the popover can show them as two rows.
 *
 * WHY by name and not by array position: the route builds `mergedTools` as
 * `[...TOOLS, ...mcpDefinitions]` and then rewrites it in place
 * (`withRunCommandRedactionState`), so positions are not stable, but names
 * are — MCP tools are always namespaced `mcp__<server>__<tool>`, and no
 * native tool starts with that prefix (`mcp_call` and `search_mcp_tools` do
 * not). Deferred (stub) MCP definitions keep their namespaced name too, so
 * they land in the MCP row, which is what the MVP shows.
 */
export function splitToolsByKind<T extends ContextToolLike>(
  tools: readonly T[]
): { systemTools: T[]; mcpTools: T[] } {
  const systemTools: T[] = [];
  const mcpTools: T[] = [];
  for (const tool of tools) {
    if (tool.function.name.startsWith(MCP_TOOL_PREFIX)) {
      mcpTools.push(tool);
    } else {
      systemTools.push(tool);
    }
  }
  return { systemTools, mcpTools };
}

/** Non-negative finite integer, or 0. */
function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** The ordered key/value parts, with `other` filled in by the caller. */
type PendingSlices = Record<Exclude<ContextSliceKey, 'other'>, number>;

/**
 * Pure: turn measured slice counts into a reconciled snapshot.
 *
 * Reconciliation rules:
 *   1. `usedTokens` is the headline. When it is 0 (the provider reported no
 *      prompt count) it is derived from the slices instead, and the snapshot
 *      is marked `estimated`.
 *   2. If the estimates OVERSHOOT `usedTokens`, only the `messages` slice is
 *      shrunk (the system prompt, skills and tool schemas are measured
 *      exactly), so the rows sum to the headline. If the fixed slices alone
 *      overshoot, they are scaled down proportionally and `messages` is 0
 *      (the sum may then fall a few tokens short; `other` takes the gap).
 *   3. If they UNDERSHOOT (the usual case: provider framing), the shortfall
 *      becomes the `other` row.
 *   4. The window is partitioned `used + buffer + free = max(limit, used)`,
 *      where the buffer is the compaction reserve clamped to what is left. A
 *      reserve larger than the remaining room (a nearly full window) must not
 *      push free space negative — the buffer simply shrinks to fit. Over the
 *      limit, buffer and free are both 0 and the sum is `used` itself.
 */
export function buildContextBreakdown(input: {
  parts: ContextBreakdownParts;
  /** The provider's prompt count for the turn; 0 when it reported none. */
  usedTokens: number;
  /** The window the server resolved; 0 when unknown. */
  limitTokens: number;
  estimated?: boolean;
}): ContextBreakdown {
  const parts: PendingSlices = {
    messages: tokenCount(input.parts.messages),
    systemPrompt: tokenCount(input.parts.systemPrompt),
    skills: tokenCount(input.parts.skills),
    systemTools: tokenCount(input.parts.systemTools),
    mcpTools: tokenCount(input.parts.mcpTools),
  };
  const sliceKeys: Array<Exclude<ContextSliceKey, 'other'>> = [
    'messages',
    'systemPrompt',
    'skills',
    'systemTools',
    'mcpTools',
  ];

  const partsSum = sliceKeys.reduce((sum, key) => sum + parts[key], 0);
  const authoritativeUsed = tokenCount(input.usedTokens);
  const usedTokens = authoritativeUsed > 0 ? authoritativeUsed : partsSum;

  // Overshoot: the estimates exceed the provider's count. The static slices
  // (system prompt, skills, tools) are measured exactly, so only the
  // conversation is shrunk to fit; it is the one estimate that is unsure.
  if (authoritativeUsed > 0 && partsSum > authoritativeUsed) {
    const fixedSum = partsSum - parts.messages;
    if (fixedSum <= authoritativeUsed) {
      parts.messages = Math.min(parts.messages, authoritativeUsed - fixedSum);
    } else {
      // The fixed slices alone overshoot: scale them proportionally, and
      // give the conversation nothing.
      const scale = authoritativeUsed / fixedSum;
      parts.messages = 0;
      for (const key of sliceKeys) {
        if (key !== 'messages') parts[key] = Math.floor(parts[key] * scale);
      }
    }
  }

  const scaledSum = sliceKeys.reduce((sum, key) => sum + parts[key], 0);
  const other = Math.max(0, usedTokens - scaledSum);

  const tokensByKey: Record<ContextSliceKey, number> = { ...parts, other };
  const slices: ContextSlice[] = CONTEXT_SLICE_KEYS.map((key) => ({
    key,
    tokens: tokensByKey[key],
  }));

  const limitTokens = tokenCount(input.limitTokens);
  const reserveTokens = limitTokens > 0 ? computeCompactionReserveTokens(limitTokens) : 0;
  const triggerTokens = limitTokens > 0 ? computeCompactionTriggerTokens(limitTokens) : 0;
  const roomLeft = Math.max(0, limitTokens - usedTokens);
  const bufferTokens = Math.min(reserveTokens, roomLeft);
  const freeTokens = Math.max(0, roomLeft - bufferTokens);

  return {
    usedTokens,
    limitTokens,
    estimated: input.estimated === true || authoritativeUsed <= 0,
    slices,
    bufferTokens,
    reserveTokens,
    triggerTokens,
    freeTokens,
  };
}

/**
 * Parse a stored `sessions.last_context_breakdown` JSON cell back into a
 * snapshot. Anything malformed, missing or from an older shape reads as
 * `null` — the popover then shows its degraded state rather than a
 * half-parsed one.
 */
export function parseStoredContextBreakdown(raw: unknown): ContextBreakdown | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isContextBreakdown(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Calibrated tokens of the skills text inside the system prompt, so `Skills`
 * can be its own row while the system prompt is one string.
 *
 * The same two builders `createSystemPrompt` uses (`src/services/chatSession.ts`)
 * produce the exact text that is inside the prompt; the caller subtracts this
 * from the prompt's own count, clamped so the two rows can never exceed the
 * prompt.
 */
export function measureSkillsTokens(model: string): number {
  try {
    const allSkills = getCachedSkills();
    const state = loadSkillState();
    const enabled = getEnabledSkills(allSkills, state);
    const text = `${buildAlwaysApplyPrompt(enabled)}${buildAvailableSkillsSummary(enabled)}`;
    if (!text.trim()) return 0;
    return countCalibratedTextTokens(text, model);
  } catch {
    // Skill discovery is best-effort for the meter: a broken skill folder must
    // not stop a turn's breakdown from being sent.
    return 0;
  }
}

/**
 * The messages the LAST model call actually received: the conversation minus
 * the final reply that call produced. The provider's prompt count excludes
 * that reply, so counting it would overshoot. Reference comparison: only the
 * very last element, and only if it IS the reply, is dropped.
 */
export function messagesSentInLastCall(
  messages: readonly ChatMessage[],
  finalReply: ChatMessage | null | undefined
): ChatMessage[] {
  if (messages.length > 0 && finalReply && messages.at(-1) === finalReply) {
    return messages.slice(0, -1);
  }
  return [...messages];
}

/**
 * The context-breakdown part of a session flush. A flush that REPLACES the
 * stored messages (auto-compaction) makes any older snapshot stale, so it
 * clears it (`null`) unless this turn already measured a new one; an append
 * leaves the stored one alone until the turn's own measurement is ready.
 */
export function statsForFlush(input: { replacing: boolean; breakdown: ContextBreakdown | null }): {
  contextBreakdown?: ContextBreakdown | null;
} {
  if (input.replacing) return { contextBreakdown: input.breakdown ?? null };
  return input.breakdown === null ? {} : { contextBreakdown: input.breakdown };
}

/**
 * Measure the slices of one completed turn. Server-side: uses the calibrated
 * tokenizer and reads the enabled skills.
 *
 * @param input.systemPrompt  the system message actually sent (`currentMessages[0]`).
 * @param input.tools         the merged tool list actually sent (`mergedTools`).
 * @param input.usedTokens    the provider's prompt count (`promptEvalCount`), 0 when unknown.
 */
export function computeTurnContextBreakdown(input: {
  model: string;
  systemPrompt: string;
  /** Conversation messages WITHOUT the system message. */
  conversationMessages: ChatMessage[];
  tools: readonly ContextToolLike[];
  limitTokens: number;
  usedTokens: number;
}): ContextBreakdown {
  const { conversationMessages, limitTokens, model, systemPrompt, tools, usedTokens } = input;

  const promptTokens =
    systemPrompt.trim().length > 0 ? countCalibratedTextTokens(systemPrompt, model) : 0;
  const skillsTokens = Math.min(measureSkillsTokens(model), promptTokens);
  const systemPromptTokens = Math.max(0, promptTokens - skillsTokens);

  const messages =
    conversationMessages.length > 0 ? countMessagesTokens(conversationMessages, model) : 0;

  const { systemTools, mcpTools } = splitToolsByKind(tools);
  const countTools = (list: readonly ContextToolLike[]): number =>
    list.length > 0 ? countCalibratedTextTokens(JSON.stringify(list), model) : 0;

  return buildContextBreakdown({
    parts: {
      messages,
      systemPrompt: systemPromptTokens,
      skills: skillsTokens,
      systemTools: countTools(systemTools),
      mcpTools: countTools(mcpTools),
    },
    usedTokens,
    limitTokens,
    estimated: usedTokens <= 0,
  });
}
