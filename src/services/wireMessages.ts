/**
 * The one place a conversation's messages become what a model is sent.
 *
 * A message carries more than the protocol knows about. The fields in
 * `UI_ONLY_FIELDS` exist for the page (and for the database), and must not
 * reach a provider: they cost bytes on every request, and a provider that
 * validates its input strictly would reject the unknown key.
 *
 * Every LLM request goes through `sendLlmChat` / `sendLlmChatStream`
 * (src/services/llm.ts), and both call `toWireMessages`, so the rule holds
 * for the main chat, sub-agents, compaction, title generation and the prompt
 * loop without any of them knowing about it. A new UI-only field is added HERE
 * and nowhere else.
 */

import type { ChatMessage } from './adapters/llmAdapter';

import { withBudgetNoteText } from './budgetNote';
import { applyPruning } from './historyPruning';

/** Message fields that are for the page and the database, never for a model. */
const UI_ONLY_FIELDS = ['subagentTraces', 'pruned'] as const;

/** True when the message carries a field that must not be sent. */
function hasUiOnlyField(message: ChatMessage): boolean {
  return (
    message.budgetNote !== undefined || UI_ONLY_FIELDS.some((field) => message[field] !== undefined)
  );
}

/**
 * The messages as a model should receive them.
 *
 * What a `pruned` mark names is left out here (`applyPruning`).
 *
 * Returns the SAME array when no message carries a UI-only field (the common
 * case), and copies only the messages that do. The input is never mutated: the
 * caller's array is the conversation's own history.
 */
export function toWireMessages(messages: ChatMessage[]): ChatMessage[] {
  if (!messages.some(hasUiOnlyField)) {
    return messages;
  }
  return messages.map((message) => {
    if (!hasUiOnlyField(message)) {
      return message;
    }
    const wire: ChatMessage = { ...applyPruning(message) };
    for (const field of UI_ONLY_FIELDS) {
      delete wire[field];
    }
    // The budget note is for the model: it becomes part of the result's text
    // here, and the field itself goes no further.
    if (message.budgetNote !== undefined) {
      // From `wire`, not `message`: a removed result must stay removed.
      wire.content = withBudgetNoteText(wire.content, message.budgetNote);
      delete wire.budgetNote;
    }
    return wire;
  });
}
