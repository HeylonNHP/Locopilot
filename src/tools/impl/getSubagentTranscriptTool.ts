import type { SubagentRunStore } from '@/services/subagentRuns/store';
import type { RequestContext, ToolCallArguments, ToolCallResult } from '@/tools/toolRegistry';
import type { ToolSchema } from '@/tools/tools';

import {
  renderTranscript,
  TRANSCRIPT_DEFAULT_LAST_TURNS,
  TRANSCRIPT_DEFAULT_MAX_CHARS,
  TRANSCRIPT_MAX_CHARS_LIMIT,
} from '@/services/subagentRuns/transcript';

export const getSubagentTranscriptToolSchema: ToolSchema = {
  name: 'get_subagent_transcript',
  description: `Read what a saved sub-agent run did (its tool calls, their results and its replies), by the handle (sa_…) a run_subagents result printed under "Saved run". Use it to find out why a run failed or what it already found, before deciding to resume it (resume_subagent) or start a new agent with a better brief. It costs your context, so it is bounded: the newest ${TRANSCRIPT_DEFAULT_LAST_TURNS} turns, at most ${TRANSCRIPT_DEFAULT_MAX_CHARS} characters, and anything cut is announced. Call it only when you need the detail. With no handle it lists this conversation's saved runs.`,
  parameters: {
    type: 'object',
    properties: {
      handle: {
        type: 'string',
        description: "The saved run to read. Omit to list this conversation's saved runs.",
      },
      last_n_turns: {
        type: 'integer',
        description: `How many of the newest turns to show (default ${TRANSCRIPT_DEFAULT_LAST_TURNS}).`,
      },
      tools_only: {
        type: 'boolean',
        description: 'Show only the tool calls, each with the start of its result.',
      },
      max_chars: {
        type: 'integer',
        description: `Most characters of turn text to return (default ${TRANSCRIPT_DEFAULT_MAX_CHARS}, at most ${TRANSCRIPT_MAX_CHARS_LIMIT}).`,
      },
    },
    required: [],
  },
};

export function getToolPrompt(): string {
  const s = getSubagentTranscriptToolSchema;
  return `- ${s.name}(handle?, last_n_turns?, tools_only?, max_chars?)\n   ${s.description}\n\n`;
}

function positiveInteger(value: unknown): number | undefined | 'invalid' {
  if (value === undefined) return undefined;
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 'invalid';
}

/** Reads a saved run (or lists them). Never throws: a problem is the result text. */
export async function executeGetSubagentTranscript(
  args: ToolCallArguments,
  context: RequestContext | undefined,
  resolveStore: () => Promise<SubagentRunStore | null>
): Promise<ToolCallResult> {
  const { handle, last_n_turns, tools_only, max_chars } = args as Record<string, unknown>;
  const lastTurns = positiveInteger(last_n_turns);
  const maxChars = positiveInteger(max_chars);
  if (lastTurns === 'invalid' || maxChars === 'invalid') {
    return {
      content:
        '[get_subagent_transcript error: last_n_turns and max_chars must be positive integers.]',
    };
  }
  if (tools_only !== undefined && typeof tools_only !== 'boolean') {
    return { content: '[get_subagent_transcript error: tools_only must be true or false.]' };
  }
  if (handle !== undefined && typeof handle !== 'string') {
    return { content: '[get_subagent_transcript error: handle must be a string.]' };
  }
  if (context?.sessionId === undefined) {
    return {
      content:
        '[get_subagent_transcript error: saved runs belong to a conversation, and this call has none.]',
    };
  }
  const store = await resolveStore().catch(() => null);
  if (!store) {
    return { content: '[get_subagent_transcript error: saved runs are not available.]' };
  }

  if (handle === undefined || handle.trim().length === 0) {
    const runs = store.listForSession(context.sessionId);
    if (runs.length === 0) return { content: 'No saved sub-agent runs in this conversation.' };
    return {
      content: runs
        .map(
          (run) =>
            `${run.handle}  agent "${run.agentId}"  ${run.status}  ${run.turn} turn${run.turn === 1 ? '' : 's'}${ 
            run.failure ? `  failure: ${run.failure}` : ''}`
        )
        .join('\n'),
    };
  }

  const run = store.get(handle.trim(), context.sessionId);
  if (!run) {
    return {
      content:
        `[get_subagent_transcript error: no saved run "${handle.trim()}" in this conversation. ` +
        `Call it with no handle to list the saved runs.]`,
    };
  }
  return {
    content: renderTranscript(run, { lastTurns, maxChars, toolsOnly: tools_only === true }),
  };
}
