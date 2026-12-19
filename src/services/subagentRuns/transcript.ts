/**
 * A readable copy of a saved sub-agent run, for the main model to read on
 * purpose (`get_subagent_transcript`). Pure: no database, no clock.
 *
 * WHY it is bounded and tail-first: a run can hold hundreds of thousands of
 * characters of tool output, and the model asked for it to learn what went
 * wrong, which is at the END. So the newest turns are kept and the oldest cut,
 * every cut is announced, and a single huge tool result is clipped on its own so
 * it cannot use the whole allowance.
 *
 * Not shown: the system prompt (identical for every agent) and reasoning text
 * (a resumed agent keeps it, but it is long and rarely what the reader needs).
 */

import type { ChatMessage } from '@/services/adapters/llmAdapter';
import type { SubagentRunRecord } from '@/services/subagentRuns/store';

export const TRANSCRIPT_DEFAULT_MAX_CHARS = 8000;
export const TRANSCRIPT_MAX_CHARS_LIMIT = 60_000;
export const TRANSCRIPT_DEFAULT_LAST_TURNS = 5;
const TASK_CLIP_CHARS = 1500;
const RESULT_CLIP_CHARS = 1500;
const TOOLS_ONLY_RESULT_CLIP_CHARS = 200;
const ARGUMENTS_CLIP_CHARS = 300;

export interface TranscriptOptions {
  /** How many of the newest agent turns to show. */
  lastTurns?: number | undefined;
  /** Show only the tool calls, with a short start of each result. */
  toolsOnly?: boolean | undefined;
  /** The most characters of turn text to return (the short header is extra). */
  maxChars?: number | undefined;
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}… [${text.length - limit} more characters]`;
}

function formatArguments(args: unknown): string {
  const text = typeof args === 'string' ? args : JSON.stringify(args ?? {});
  return clip(text, ARGUMENTS_CLIP_CHARS);
}

interface Turn {
  number: number;
  assistant: ChatMessage;
  results: ChatMessage[];
}

/** Splits the messages after the system prompt into the task, notes and turns. */
function splitMessages(messages: readonly ChatMessage[]): { task: string; turns: Turn[] } {
  const body = messages.filter((message) => message.role !== 'system');
  const firstUser = body.findIndex((message) => message.role === 'user');
  const task = firstUser === -1 ? '' : (body[firstUser]?.content ?? '');
  const turns: Turn[] = [];
  body.forEach((message, index) => {
    if (index === firstUser) return;
    switch (message.role) {
      case 'assistant': {
        turns.push({ number: turns.length + 1, assistant: message, results: [] });

        break;
      }
      case 'tool': {
        turns.at(-1)?.results.push(message);

        break;
      }
      case 'user': {
        // A resume or steering note: shown in the turn it arrived before.
        const next = turns.at(-1);
        if (next) next.results.push(message);

        break;
      }
      // No default
    }
  });
  return { task, turns };
}

function renderTurn(turn: Turn, toolsOnly: boolean): string {
  const lines = [`--- turn ${turn.number} ---`];
  const text = turn.assistant.content.trim();
  if (text && !toolsOnly) lines.push(`assistant: ${text}`);
  const calls = turn.assistant.tool_calls ?? [];
  const resultClip = toolsOnly ? TOOLS_ONLY_RESULT_CLIP_CHARS : RESULT_CLIP_CHARS;
  const answers = new Map(
    turn.results.filter((r) => r.role === 'tool' && r.tool_call_id).map((r) => [r.tool_call_id, r])
  );
  for (const call of calls) {
    lines.push(`tool call: ${call.function.name} ${formatArguments(call.function.arguments)}`);
    const answer = call.id ? answers.get(call.id) : undefined;
    lines.push(answer ? `  result: ${clip(answer.content, resultClip)}` : '  result: (none saved)');
  }
  // Results with no matching call id (some providers send none), in order.
  const matched = new Set(calls.map((call) => call.id));
  for (const result of turn.results) {
    if (result.role === 'tool' && (!result.tool_call_id || !matched.has(result.tool_call_id))) {
      lines.push(`  result: ${clip(result.content, resultClip)}`);
    }
    if (result.role === 'user' && !toolsOnly) {
      lines.push(`note to agent: ${clip(result.content, TASK_CLIP_CHARS)}`);
    }
  }
  return lines.join('\n');
}

/** Renders a saved run as text, newest turns first kept, within `maxChars`. */
export function renderTranscript(
  run: Pick<
    SubagentRunRecord,
    'handle' | 'agentId' | 'status' | 'turn' | 'failure' | 'messages' | 'compactionCount'
  >,
  options: TranscriptOptions = {}
): string {
  const maxChars = Math.min(
    Math.max(options.maxChars ?? TRANSCRIPT_DEFAULT_MAX_CHARS, 500),
    TRANSCRIPT_MAX_CHARS_LIMIT
  );
  const lastTurns = Math.max(1, Math.floor(options.lastTurns ?? TRANSCRIPT_DEFAULT_LAST_TURNS));
  const { task, turns } = splitMessages(run.messages);
  const shown = turns.slice(-lastTurns);

  const header = [
    `Sub-agent "${run.agentId}" (${run.handle}): ${run.status}, ${turns.length} turn${turns.length === 1 ? '' : 's'} saved${
      run.compactionCount > 0
        ? `, compacted ${run.compactionCount}x (earlier turns are summarised)`
        : ''
    }${run.failure ? `\nfailure: ${run.failure}` : ''}`,
    `task: ${clip(task, TASK_CLIP_CHARS)}`,
    turns.length > shown.length
      ? `[showing the last ${shown.length} of ${turns.length} turns; raise last_n_turns to see more]`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const body = shown.map((turn) => renderTurn(turn, options.toolsOnly === true)).join('\n\n');
  const room = maxChars;
  if (body.length <= room) return `${header}\n\n${body}`;

  const marker = `[… ${body.length - room} earlier characters omitted; raise max_chars (up to ${TRANSCRIPT_MAX_CHARS_LIMIT}) or lower last_n_turns]`;
  const keep = Math.max(0, room - marker.length - 1);
  return `${header}\n\n${marker}\n${body.slice(body.length - keep)}`;
}
