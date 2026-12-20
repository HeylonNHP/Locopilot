/**
 * The rules that turn what a sub-agent writes into its list of steps
 * (docs/SUBAGENT_BUBBLES_PLAN.md, Phase 1).
 *
 * ONE COPY, TWO USERS. The server's `SubagentTraceBook` (what is saved) and
 * the page's store (what is shown live) both apply events through
 * `applySubagentStepEvent`, so the trace the user watched and the trace that
 * is reloaded from the database are built by the same code and cannot drift.
 *
 * Pure and type-only imports, so the browser bundle can use it.
 *
 * THE RULES:
 * - A chunk extends the LAST step when it is the same kind and the same turn;
 *   otherwise it starts a new step. A thinking piece and a text piece never
 *   merge, and neither do two turns.
 * - A line becomes a notice. Consecutive lines of one turn and tone are one
 *   notice, joined by newlines (a command's output would otherwise be one
 *   step per line).
 * - A dropped turn loses its thinking and text steps ONLY. Its notices stay,
 *   as they did when the trace was flat text: the old drop counted only the
 *   streamed characters, and a notice such as "↻ Retrying this turn" is the
 *   user's explanation of the drop. A dropped turn has no tool steps: tools
 *   run only after a turn's model call has finished, and a turn is dropped
 *   only when its call failed.
 * - A tool start adds a tool step (a card). Its progress lines and its result
 *   go to the LATEST tool step with that key; the key is made by the
 *   sub-agent loop (`<turn>.<index>`), so it names one card. A progress line
 *   that repeats the card's previous line is skipped: `run_command` reports
 *   "receiving stdout..." for every piece of output, and the full text is
 *   saved (D5). A progress line for a card that does not exist becomes a
 *   notice, so it is never lost.
 * - An update replaces only the step it changes; every other step keeps its
 *   identity, and an event that changes nothing returns the SAME array, so a
 *   memoised step is not redrawn (tests/message-memo.test.mjs).
 */

import type {
  SubagentContextUsage,
  SubagentNoticeTone,
  SubagentSavedRun,
  SubagentStep,
  SubagentToolResult,
  SubagentTrace,
} from '@/services/adapters/llmAdapter';

export type SubagentChunkKind = 'thinking' | 'content';

export type SubagentStepEvent =
  | { kind: 'chunk'; type: SubagentChunkKind; turn?: number; text: string }
  | { kind: 'line'; turn?: number; text: string; tone?: SubagentNoticeTone; callId?: string }
  | { kind: 'toolStart'; turn?: number; callId: string; name: string; arguments: string }
  | { kind: 'toolResult'; callId: string; result: SubagentToolResult }
  | { kind: 'dropTurn'; turn: number };

type ToolStep = Extract<SubagentStep, { kind: 'tool' }>;

/**
 * The turn a write with no turn of its own belongs to: the last step's, or 0
 * before the agent has written anything. Used for writes from outside the
 * agent's loop (the batch's own lines) and for events from an older server.
 */
export function lastTurnOf(steps: readonly SubagentStep[]): number {
  return steps.at(-1)?.turn ?? 0;
}

/** One turn's steps, with the index of its first step in the whole list. */
export interface SubagentTurnGroup {
  turn: number;
  first: number;
  steps: SubagentStep[];
}

/**
 * Consecutive steps of one turn form a group; steps are appended in turn
 * order. The trace on the page and `/dump` group the same way, so "Turn 3"
 * means the same steps in both.
 */
export function groupStepsByTurn(steps: readonly SubagentStep[]): SubagentTurnGroup[] {
  const groups: SubagentTurnGroup[] = [];
  steps.forEach((step, index) => {
    const current = groups.at(-1);
    if (current && current.turn === step.turn) {
      current.steps.push(step);
    } else {
      groups.push({ turn: step.turn, first: index, steps: [step] });
    }
  });
  return groups;
}

/** A reply or reasoning piece that holds only whitespace: it draws nothing. */
export function isBlankStep(step: SubagentStep): boolean {
  return (step.kind === 'text' || step.kind === 'thinking') && step.text.trim() === '';
}

/**
 * The heading of each turn group, in order, or `null` for a group that is
 * all blank and is not shown. Turns are numbered by POSITION, counting only
 * the groups shown: every model call has its own stored number, a retried one
 * included, so stored numbers skip. Turn 0 (lines written before the first
 * model call) is "Before the first turn". The ONE rule for the page and
 * `/dump`, so a turn has the same number in both.
 */
export function labelTurnGroups(groups: readonly SubagentTurnGroup[]): (string | null)[] {
  let position = 0;
  return groups.map((group) => {
    if (group.steps.every(isBlankStep)) return null;
    if (group.turn === 0) return 'Before the first turn';
    position += 1;
    return `Turn ${position}`;
  });
}

/** Apply one event. Returns the SAME array when nothing changed. */
export function applySubagentStepEvent(
  steps: SubagentStep[],
  event: SubagentStepEvent
): SubagentStep[] {
  switch (event.kind) {
    case 'chunk': {
      if (!event.text) return steps;
      const kind = event.type === 'thinking' ? 'thinking' : 'text';
      const turn = event.turn ?? lastTurnOf(steps);
      const last = steps.at(-1);
      if (last && last.kind === kind && last.turn === turn) {
        return replaceLast(steps, { ...last, text: last.text + event.text });
      }
      return [...steps, { kind, turn, text: event.text }];
    }
    case 'line': {
      if (!event.text) return steps;
      if (event.callId !== undefined) {
        const index = lastToolIndex(steps, event.callId);
        if (index >= 0) return appendProgress(steps, index, event.text);
      }
      const tone = event.tone ?? 'info';
      const turn = event.turn ?? lastTurnOf(steps);
      const last = steps.at(-1);
      if (last && last.kind === 'notice' && last.turn === turn && last.tone === tone) {
        return replaceLast(steps, { ...last, text: `${last.text}\n${event.text}` });
      }
      return [...steps, { kind: 'notice', turn, text: event.text, tone }];
    }
    case 'toolStart': {
      const turn = event.turn ?? lastTurnOf(steps);
      return [
        ...steps,
        {
          kind: 'tool',
          turn,
          callId: event.callId,
          name: event.name,
          arguments: event.arguments,
          progress: '',
        },
      ];
    }
    case 'toolResult': {
      const index = lastToolIndex(steps, event.callId);
      if (index < 0) return steps;
      const tool = steps[index] as ToolStep;
      return replaceAt(steps, index, { ...tool, result: event.result });
    }
    case 'dropTurn': {
      const kept = steps.filter(
        (step) => step.turn !== event.turn || (step.kind !== 'thinking' && step.kind !== 'text')
      );
      return kept.length === steps.length ? steps : kept;
    }
    default: {
      const unhandled: never = event;
      return unhandled;
    }
  }
}

function replaceLast(steps: SubagentStep[], step: SubagentStep): SubagentStep[] {
  return replaceAt(steps, steps.length - 1, step);
}

function replaceAt(steps: SubagentStep[], index: number, step: SubagentStep): SubagentStep[] {
  const next = [...steps];
  next[index] = step;
  return next;
}

/** The index of the LATEST tool step with this key, or -1. */
function lastToolIndex(steps: readonly SubagentStep[], callId: string): number {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step?.kind === 'tool' && step.callId === callId) return index;
  }
  return -1;
}

/** Add a progress line to a card, unless it repeats the card's last line. */
function appendProgress(steps: SubagentStep[], index: number, line: string): SubagentStep[] {
  const tool = steps[index] as ToolStep;
  const lastLine = tool.progress.slice(tool.progress.lastIndexOf('\n') + 1);
  if (tool.progress !== '' && lastLine === line) return steps;
  const progress = tool.progress === '' ? line : `${tool.progress}\n${line}`;
  return replaceAt(steps, index, { ...tool, progress });
}

/** Apply an event to a trace's steps, keeping the trace itself when nothing changed. */
export function applyToTrace(trace: SubagentTrace, event: SubagentStepEvent): SubagentTrace {
  const steps = trace.steps ?? [];
  const next = applySubagentStepEvent(steps, event);
  return next === steps && trace.steps !== undefined ? trace : { ...trace, steps: next };
}

// ── Reading steps from untrusted input (a request body, a database row) ──────

const TONES: ReadonlySet<string> = new Set(['info', 'warning', 'error']);

function isTurn(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * One step from untrusted input, or `null` to drop it. A step of a kind this
 * build does not know is DROPPED, not fatal, so a newer row read by an older
 * build loses that step and keeps the rest (plan §3.4).
 */
function normaliseStep(value: unknown): SubagentStep | null {
  if (typeof value !== 'object' || value === null) return null;
  const {
    kind,
    turn,
    text,
    tone,
    callId,
    name,
    arguments: args,
    progress,
    result,
  } = value as Record<string, unknown>;
  if (!isTurn(turn)) return null;
  switch (kind) {
    case 'thinking':
    case 'text': {
      return typeof text === 'string' ? { kind, turn, text } : null;
    }
    case 'notice': {
      if (typeof text !== 'string') return null;
      return {
        kind: 'notice',
        turn,
        text,
        tone: typeof tone === 'string' && TONES.has(tone) ? (tone as SubagentNoticeTone) : 'info',
      };
    }
    case 'tool': {
      if (
        typeof callId !== 'string' ||
        typeof name !== 'string' ||
        typeof args !== 'string' ||
        typeof progress !== 'string'
      ) {
        return null;
      }
      const tool: SubagentStep = { kind: 'tool', turn, callId, name, arguments: args, progress };
      const toolResult = normaliseToolResult(result);
      if (toolResult) tool.result = toolResult;
      return tool;
    }
    default: {
      return null;
    }
  }
}

function normaliseToolResult(value: unknown): SubagentToolResult | null {
  if (typeof value !== 'object' || value === null) return null;
  const { text, isError, images } = value as Record<string, unknown>;
  if (typeof text !== 'string' || typeof isError !== 'boolean') return null;
  const result: SubagentToolResult = { text, isError };
  if (isTurn(images) && images > 0) result.images = images;
  return result;
}

/** The valid steps of an untrusted list, in order; anything that is not a list reads as none. */
export function normaliseSubagentSteps(value: unknown): SubagentStep[] {
  if (!Array.isArray(value)) return [];
  const steps: SubagentStep[] = [];
  for (const item of value) {
    const step = normaliseStep(item);
    if (step) steps.push(step);
  }
  return steps;
}

/**
 * A copy of a step with every free text run through `clean` (special-token
 * stripping, per the setting). Identifiers (a nested call id, a tool name)
 * are passed through `cleanIdentifier`, which always strips.
 */
export function mapStepText(
  step: SubagentStep,
  clean: (text: string) => string,
  cleanIdentifier: (text: string) => string
): SubagentStep {
  switch (step.kind) {
    case 'thinking':
    case 'text':
    case 'notice': {
      return { ...step, text: clean(step.text) };
    }
    case 'tool': {
      return {
        ...step,
        callId: cleanIdentifier(step.callId),
        name: cleanIdentifier(step.name),
        arguments: clean(step.arguments),
        progress: clean(step.progress),
        ...(step.result ? { result: { ...step.result, text: clean(step.result.text) } } : {}),
      };
    }
    default: {
      const unhandled: never = step;
      return unhandled;
    }
  }
}

/** A saved-run badge from untrusted input, or `undefined` when it is not one. */
export function normaliseSavedRun(value: unknown): SubagentSavedRun | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { handle, status } = value as Record<string, unknown>;
  if (typeof handle !== 'string' || handle.length === 0 || handle.length > 64) return undefined;
  if (status !== 'stopped' && status !== 'failed') return undefined;
  return { handle, status };
}

/** A context-usage reading from untrusted input, or `undefined` when it is not one. */
export function normaliseContextUsage(value: unknown): SubagentContextUsage | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { usedTokens, windowTokens, compactAtTokens } = value as Record<string, unknown>;
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!ok(usedTokens) || !ok(windowTokens) || !ok(compactAtTokens)) return undefined;
  return { usedTokens, windowTokens, compactAtTokens };
}

/**
 * A trace from untrusted input, or `null` when it is not one. A trace needs an
 * agent id and either steps or the legacy flat `content`.
 */
export function normaliseSubagentTrace(value: unknown): SubagentTrace | null {
  if (typeof value !== 'object' || value === null) return null;
  const trace = value as Record<string, unknown>;
  if (typeof trace.agentId !== 'string') return null;
  const hasSteps = Array.isArray(trace.steps);
  const hasContent = typeof trace.content === 'string';
  if (!hasSteps && !hasContent) return null;
  const out: SubagentTrace = { agentId: trace.agentId };
  if (hasContent) out.content = trace.content as string;
  if (hasSteps) out.steps = normaliseSubagentSteps(trace.steps);
  if (isTurn(trace.finalTurn)) out.finalTurn = trace.finalTurn;
  const savedRun = normaliseSavedRun(trace.savedRun);
  if (savedRun) out.savedRun = savedRun;
  const contextUsage = normaliseContextUsage(trace.contextUsage);
  if (contextUsage) out.contextUsage = contextUsage;
  return out;
}
