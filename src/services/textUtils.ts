/**
 * Utilities for cleaning model and tool-generated text before it enters
 * the conversation history or gets tokenized.
 *
 * This module strips reserved LLM control tokens such as <|fim_prefix|>
 * from assistant content, tool results, and persisted messages so the
 * tokenizer and provider do not see invalid internal markers.
 */
import type { ChatMessage, SubagentTrace, ToolCall } from './adapters/llmAdapter';

import { normalisePruneMark } from './pruneMark';
import {
  mapStepText,
  normaliseContextUsage,
  normaliseSavedRun,
  normaliseSubagentSteps,
} from './subagentSteps';

const SPECIAL_LLM_TOKENS = [
  '<|fim_prefix|>',
  '<|fim_suffix|>',
  '<|fim_middle|>',
  '<|fim_pad|>',
  '<|endoftext|>',
  '<|channel|>',
  '<channel|>',
];

const SPECIAL_LLM_TOKENS_PATTERN = new RegExp(
  SPECIAL_LLM_TOKENS.map((token) => token.replaceAll(/[$()*+.?[\\\]^{|}]/g, String.raw`\$&`)).join(
    '|'
  ),
  'g'
);

function stripSpecialTokensFromValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return stripSpecialTokens(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => stripSpecialTokensFromValue(item));
  }

  if (value && typeof value === 'object') {
    const cleanedObject: Record<string, unknown> = {};
    for (const [key, nestedValue] of Object.entries(value as Record<string, unknown>)) {
      cleanedObject[key] = stripSpecialTokensFromValue(nestedValue);
    }
    return cleanedObject;
  }

  return value;
}

export function stripSpecialTokens(text: string): string {
  if (!text) return text;
  return text.replace(SPECIAL_LLM_TOKENS_PATTERN, '');
}

/** `stripSpecialTokens` when `enabled`, the text unchanged otherwise. */
export function maybeStripSpecialTokens(text: string, enabled: boolean): string {
  return enabled ? stripSpecialTokens(text) : text;
}

export interface SanitizeOptions {
  /**
   * Strip special model tokens from the text fields. Defaults to true; the
   * server passes the `stripSpecialTokens` setting
   * (`src/services/specialTokenSetting.ts`).
   */
  stripTokens?: boolean;
}

/**
 * A clean copy of a message: only the known fields, and (unless
 * `stripTokens` is false) no special model tokens in its text.
 */
export function sanitizeChatMessage(
  message: ChatMessage,
  options: SanitizeOptions = {}
): ChatMessage {
  const strip = options.stripTokens ?? true;
  const clean = (text: string): string => maybeStripSpecialTokens(text, strip);
  const sanitizedMessage: ChatMessage = {
    role: message.role,
    content: clean(message.content ?? ''),
  };

  if (message.thinking !== undefined) {
    sanitizedMessage.thinking = clean(message.thinking);
  }

  if (message.images?.length) {
    sanitizedMessage.images = [...message.images];
  }

  const pruned = normalisePruneMark(message.pruned);
  if (pruned) {
    sanitizedMessage.pruned = pruned;
  }

  if (message.tool_call_id !== undefined) {
    sanitizedMessage.tool_call_id = message.tool_call_id;
  }

  if (message.tool_calls && message.tool_calls.length > 0) {
    sanitizedMessage.tool_calls = message.tool_calls.map((toolCall) => ({
      id: toolCall.id,
      function: {
        // An identifier, matched against the tool registry: always cleaned,
        // whatever the setting.
        name: stripSpecialTokens(toolCall.function.name),
        arguments: (strip
          ? stripSpecialTokensFromValue(toolCall.function.arguments)
          : toolCall.function.arguments) as ToolCall['function']['arguments'],
      },
    })) as [ToolCall, ...ToolCall[]];
  }

  if (message.subagentTraces && message.subagentTraces.length > 0) {
    sanitizedMessage.subagentTraces = message.subagentTraces.map((trace) => {
      // An identifier (the trace's key): always cleaned, whatever the setting.
      const out: SubagentTrace = { agentId: stripSpecialTokens(trace.agentId) };
      // A legacy trace keeps its flat text; a trace with steps has none.
      if (typeof trace.content === 'string') out.content = clean(trace.content);
      if (trace.steps !== undefined) {
        out.steps = normaliseSubagentSteps(trace.steps).map((step) =>
          mapStepText(step, clean, stripSpecialTokens)
        );
      }
      const { finalTurn } = trace;
      if (typeof finalTurn === 'number' && Number.isInteger(finalTurn) && finalTurn >= 0) {
        out.finalTurn = finalTurn;
      }
      const savedRun = normaliseSavedRun(trace.savedRun);
      if (savedRun) out.savedRun = savedRun;
      const contextUsage = normaliseContextUsage(trace.contextUsage);
      if (contextUsage) out.contextUsage = contextUsage;
      return out;
    });
  }

  if (typeof message.createdAt === 'string') {
    sanitizedMessage.createdAt = message.createdAt;
  }

  if (typeof message.id === 'number') {
    (sanitizedMessage as ChatMessage & { id?: number }).id = message.id;
  }

  return sanitizedMessage;
}
