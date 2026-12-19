import type { ChatMessage } from '@/services/adapters/llmAdapter';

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
  if (a.tool_calls || b.tool_calls) {
    return JSON.stringify(a.tool_calls) === JSON.stringify(b.tool_calls);
  }
  return true;
}

/**
 * Merge the client's view of the conversation into the freshly-loaded DB state.
 * Preserves any messages already persisted (e.g. from a concurrent tab) and
 * appends only the client messages that are new.
 */
export function mergeClientMessages(fresh: ChatMessage[], client: ChatMessage[]): ChatMessage[] {
  let prefix = 0;
  const maxPrefix = Math.min(fresh.length, client.length);
  while (prefix < maxPrefix && messagesEqual(fresh[prefix]!, client[prefix]!)) {
    prefix++;
  }
  return [
    ...fresh,
    // Only a message with no database id is new. An id that is in `fresh` is
    // already saved (content can differ, e.g. after special-token stripping),
    // and one that is not was removed or replaced while this request was in
    // flight: appending either would duplicate or resurrect a row.
    ...client.slice(prefix).filter((message) => typeof message.id !== 'number'),
  ];
}
