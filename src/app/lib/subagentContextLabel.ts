/**
 * The text a sub-agent's trace header shows for its context usage.
 *
 * Pure (no React, no store) so the wording is testable. The count is the
 * sub-agent's own local estimate — the number its compaction gate compares —
 * so it is prefixed with `≈`, and "compacts at" is the gate's own trigger.
 */

import type { SubagentContextUsage } from '@/services/adapters/llmAdapter';

/** From this share of the compaction trigger on, the header is highlighted. */
export const SUBAGENT_CONTEXT_NEAR_COMPACTION_RATIO = 0.9;

export interface SubagentContextLabel {
  /** Shown in the header, e.g. `≈186,229 / 500,000 tokens (37%) · compacts at 476,830`. */
  text: string;
  /** The tooltip: what the number is and when compaction fires. */
  title: string;
  /** True when the agent is close to (or past) its compaction trigger. */
  nearCompaction: boolean;
}

const formatCount = (value: number): string => Math.round(value).toLocaleString('en-AU');

export function describeSubagentContext(usage: SubagentContextUsage): SubagentContextLabel {
  const used = formatCount(usage.usedTokens);
  if (usage.windowTokens <= 0) {
    return {
      text: `≈${used} tokens`,
      title: 'Estimated tokens in this sub-agent’s context. No context window is set, so it does not compact.',
      nearCompaction: false,
    };
  }
  const percent = Math.round((usage.usedTokens / usage.windowTokens) * 100);
  const compactAt = formatCount(usage.compactAtTokens);
  return {
    text: `≈${used} / ${formatCount(usage.windowTokens)} tokens (${percent}%) · compacts at ${compactAt}`,
    title:
      `Estimated tokens in this sub-agent’s context (local count, tool definitions not included). ` +
      `It compacts at about ${compactAt} tokens.`,
    nearCompaction:
      usage.compactAtTokens > 0 &&
      usage.usedTokens >= usage.compactAtTokens * SUBAGENT_CONTEXT_NEAR_COMPACTION_RATIO,
  };
}
