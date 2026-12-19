/**
 * Runtime check for a conversation message that arrives in a request body.
 *
 * The chat and compact routes both accept the page's copy of the conversation,
 * which is untrusted input that is later sanitised and written to the database.
 * One guard keeps the two routes' rules identical, and checks the nested
 * `subagentTraces` list too: a malformed list would otherwise throw deep inside
 * the sanitiser instead of being refused up front.
 */

import type { ChatMessage, SubagentTrace } from '@/services/adapters/llmAdapter';

import { isPruneMark } from '@/services/pruneMark';

const ROLES: ReadonlySet<string> = new Set(['system', 'user', 'assistant', 'tool']);

/**
 * A trace needs an agent id and either steps (a list) or the legacy flat
 * `content`. The steps themselves are checked loosely here: the sanitiser
 * drops a step it does not recognise (`normaliseSubagentSteps`), so a step of
 * a newer kind costs that step, not the whole request.
 */
function isSubagentTrace(value: unknown): value is SubagentTrace {
  if (typeof value !== 'object' || value === null) return false;
  const trace = value as Record<string, unknown>;
  if (typeof trace.agentId !== 'string') return false;
  if (trace.content !== undefined && typeof trace.content !== 'string') return false;
  if (trace.steps !== undefined && !Array.isArray(trace.steps)) return false;
  return typeof trace.content === 'string' || Array.isArray(trace.steps);
}

/** True when `value` has the shape of a `ChatMessage` the routes can safely process. */
export function isChatMessage(value: unknown): value is ChatMessage {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Record<string, unknown>;
  if (typeof message.role !== 'string' || !ROLES.has(message.role)) return false;
  if (typeof message.content !== 'string') return false;
  if (message.pruned !== undefined && !isPruneMark(message.pruned)) return false;
  const traces = message.subagentTraces;
  return traces === undefined || (Array.isArray(traces) && traces.every(isSubagentTrace));
}
