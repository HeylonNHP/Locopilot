/**
 * The sub-agent traces of a `/dump` file (docs/SUBAGENT_BUBBLES_PLAN.md,
 * Phase 5, decision D2: steps, not flat text).
 *
 * A trace is printed under the tool message that carries it, agent by agent
 * and turn by turn, in the order the steps were written: reasoning, reply
 * text, notices (with their tone) and one block per tool the agent ran
 * (arguments, progress, result). The turn whose text is the agent's final
 * report is marked. A trace saved before steps existed is printed as its flat
 * text.
 *
 * NOTHING IS CUT. A dump is a debug export, so every text is written in full
 * (the owner's decision, 2026-12-14), including tool results, which can be a
 * whole web page (about 135,000 characters). The page's display limits
 * (`SUBAGENT_TOOL_*`) do not apply here. Every text goes in a fence it cannot
 * close (`fencedBlock`), so the file's structure survives any content.
 *
 * The body of a `/dump` request is untrusted, so each trace is read through
 * `normaliseSubagentTrace`, the reader the database and the chat route use:
 * a malformed trace is skipped and a step of an unknown kind is dropped.
 *
 * Turns are numbered by position, as on the page (`labelTurnGroups`), so
 * "Turn 3" in the file is "Turn 3" on screen; the stored number is added
 * when it differs, because a retried model call skips a number.
 */

import type { ChatMessage, SubagentStep, SubagentTrace } from './adapters/llmAdapter';

import { fencedBlock } from './markdownFence';
import {
  groupStepsByTurn,
  isBlankStep,
  labelTurnGroups,
  normaliseSubagentTrace,
} from './subagentSteps';

/** The valid traces of an untrusted value, in order. */
function readTraces(value: unknown): SubagentTrace[] {
  if (!Array.isArray(value)) return [];
  const traces: SubagentTrace[] = [];
  for (const item of value) {
    const trace = normaliseSubagentTrace(item);
    if (trace) traces.push(trace);
  }
  return traces;
}

/** How many valid traces the messages carry, for the dump's summary. */
export function countSubagentTraces(messages: readonly ChatMessage[]): number {
  return messages.reduce((total, message) => total + readTraces(message.subagentTraces).length, 0);
}

function plural(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? '' : 's'}`;
}

function renderTool(step: Extract<SubagentStep, { kind: 'tool' }>): string {
  let status: string;
  if (step.result === undefined) {
    status = 'no result (interrupted)';
  } else if (step.result.isError) {
    status = 'failed';
  } else {
    status = 'finished';
  }
  const parts = [
    `**Tool \`${step.name}\`** (call ${step.callId}, ${status})`,
    '',
    'Arguments:',
    '',
    fencedBlock(step.arguments, 'json'),
  ];
  if (step.progress !== '') {
    parts.push('', 'Progress:', '', fencedBlock(step.progress));
  }
  if (step.result !== undefined) {
    const extras = [plural(step.result.text.length, 'character')];
    if (step.result.images) {
      extras.push(`${plural(step.result.images, 'image')}, not kept in the trace`);
    }
    parts.push('', `Result (${extras.join('; ')}):`, '', fencedBlock(step.result.text));
  }
  return parts.join('\n');
}

function renderStep(step: SubagentStep): string {
  switch (step.kind) {
    case 'thinking': {
      return ['**Reasoning**', '', fencedBlock(step.text)].join('\n');
    }
    case 'text': {
      return ['**Reply**', '', fencedBlock(step.text, 'markdown')].join('\n');
    }
    case 'notice': {
      const label = step.tone === 'info' ? 'Notice' : `Notice (${step.tone})`;
      return [`**${label}**`, '', fencedBlock(step.text)].join('\n');
    }
    case 'tool': {
      return renderTool(step);
    }
    default: {
      const unhandled: never = step;
      return unhandled;
    }
  }
}

function renderStepsTrace(trace: SubagentTrace, steps: SubagentStep[]): string[] {
  // Grouped and labelled exactly as on the page (`labelTurnGroups`), so a
  // turn has the same number in both; a whitespace-only piece is skipped, as
  // the page draws nothing for it.
  const groups = groupStepsByTurn(steps);
  const labels = labelTurnGroups(groups);
  // The report's turn: the LAST group with that number, as on the page.
  const reportGroup =
    trace.finalTurn === undefined ? undefined : groups.findLast((g) => g.turn === trace.finalTurn);
  const parts: string[] = [];
  let position = 0;
  groups.forEach((group, index) => {
    const label = labels[index];
    if (label === null || label === undefined) return;
    let heading = label;
    if (group.turn > 0) {
      position += 1;
      // The stored number, when a retried model call made it differ.
      if (group.turn !== position) heading += ` (model call ${group.turn})`;
    }
    if (group === reportGroup) heading += ' — final report';
    const shown = group.steps.filter((step) => !isBlankStep(step));
    parts.push('', `##### ${heading}`, '', shown.map(renderStep).join('\n\n'));
  });
  if (parts.length === 0) parts.push('', '_No steps recorded._');
  return parts;
}

function describeTrace(trace: SubagentTrace, steps: SubagentStep[] | undefined): string {
  if (steps === undefined) return 'saved before steps existed: flat text';
  const turns = new Set(steps.filter((s) => s.turn > 0).map((s) => s.turn)).size;
  const tools = steps.filter((s) => s.kind === 'tool').length;
  const facts = [plural(turns, 'model call'), plural(tools, 'tool call')];
  facts.push(trace.finalTurn === undefined ? 'no final report' : 'with a final report');
  if (trace.savedRun) facts.push(`saved run ${trace.savedRun.handle} (${trace.savedRun.status})`);
  return facts.join(', ');
}

function renderTrace(trace: SubagentTrace): string {
  const steps = trace.steps;
  const parts = [`#### Sub-agent \`${trace.agentId}\` (${describeTrace(trace, steps)})`];
  if (steps === undefined) {
    parts.push('', fencedBlock(trace.content ?? ''));
  } else {
    parts.push(...renderStepsTrace(trace, steps));
  }
  return parts.join('\n');
}

/**
 * The traces a message carries, as a markdown section, or `''` when it carries
 * none. `value` is the message's `subagentTraces`, read as untrusted.
 */
export function renderSubagentTraces(value: unknown): string {
  const traces = readTraces(value);
  if (traces.length === 0) return '';
  return [
    `### Sub-agent Traces (${traces.length})`,
    '',
    'What each agent of this call did, in order. Shown in full: nothing is cut.',
    '',
    traces.map(renderTrace).join('\n\n'),
  ].join('\n');
}
