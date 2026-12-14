import type { ChatMessage } from '@/app/lib/chatStore';

/**
 * The conversation as a CHAT request sends it: without sub-agent traces.
 *
 * WHY. A trace holds the full text of every tool its agents ran (the owner's
 * decision D5, docs/SUBAGENT_BUBBLES_PLAN.md), and the page posts its whole
 * history with every message. The chat route does not use those copies: it
 * reads the conversation from the database and takes only the NEW messages
 * from the request (`mergeClientMessages`), so posting the traces only made
 * every request bigger. The one message that can still carry a posted trace
 * into the database is one the server never saved (it has no numeric id);
 * dropping that trace is the accepted cost (owner's decision, 2026-12-14).
 *
 * NOT for `/compact`: it compacts the conversation the page sends, and the
 * preserved tool messages must keep their traces.
 *
 * A message with no traces is passed through as it is (same object).
 */
export function withoutSubagentTraces(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    if (message.subagentTraces === undefined) return message;
    const { subagentTraces: _traces, ...rest } = message;
    return rest;
  });
}
