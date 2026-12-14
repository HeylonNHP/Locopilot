/**
 * A sub-agent's context usage, as its trace header shows it.
 *
 * Measured against the window the sub-agent's compaction gate uses
 * (`config.numCtx`) and the SAME trigger (`computeCompactionTriggerTokens`),
 * so "compacts at" in the page is the point `autoCompactSubAgentIfNeeded`
 * (src/tools/impl/subAgentTool.ts) fires. A window of 0 or less means "no
 * window": both limits are 0.
 *
 * Its own module (not in `subAgentTool.ts`) so it can be tested without
 * loading the tool registry.
 */

import type { SubagentContextUsage } from '@/services/adapters/llmAdapter';

import { computeCompactionTriggerTokens } from '@/services/compact/budget';

export function subAgentContextUsage(usedTokens: number, numCtx: number): SubagentContextUsage {
  const windowTokens = Math.max(numCtx, 0);
  return {
    usedTokens,
    windowTokens,
    compactAtTokens: windowTokens > 0 ? computeCompactionTriggerTokens(windowTokens) : 0,
  };
}
