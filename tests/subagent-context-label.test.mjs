/**
 * The context-usage text in a sub-agent's trace header
 * (src/app/lib/subagentContextLabel.ts), and the numbers the sub-agent tool
 * reports into it (`subAgentContextUsage`, src/services/subagentContextUsage.ts):
 * "compacts at" must be the sub-agent's own compaction trigger.
 */

import { describe, expect, test } from '@jest/globals';

import { describeSubagentContext } from '../src/app/lib/subagentContextLabel.ts';
import { computeCompactionTriggerTokens } from '../src/services/compact/budget.ts';
import { subAgentContextUsage } from '../src/services/subagentContextUsage.ts';

describe('subAgentContextUsage', () => {
  test.each([8192, 32768, 500000])('compacts at the gate’s own trigger for a %i window', (numCtx) => {
    expect(subAgentContextUsage(1000, numCtx)).toStrictEqual({
      usedTokens: 1000,
      windowTokens: numCtx,
      compactAtTokens: computeCompactionTriggerTokens(numCtx),
    });
  });

  test.each([0, -1])('a window of %i means no window and no trigger', (numCtx) => {
    expect(subAgentContextUsage(1000, numCtx)).toStrictEqual({
      usedTokens: 1000,
      windowTokens: 0,
      compactAtTokens: 0,
    });
  });
});

describe('describeSubagentContext', () => {
  test('shows the estimate, the window, the share and the trigger', () => {
    const label = describeSubagentContext({
      usedTokens: 186229,
      windowTokens: 500000,
      compactAtTokens: 476830,
    });
    expect(label.text).toBe('≈186,229 / 500,000 tokens (37%) · compacts at 476,830');
    expect(label.title).toContain('476,830');
    expect(label.nearCompaction).toBe(false);
  });

  test.each([
    [5529, false],
    [5530, true],
    [7000, true],
  ])('%i tokens against a 6144 trigger: near compaction = %s', (usedTokens, near) => {
    const label = describeSubagentContext({ usedTokens, windowTokens: 8192, compactAtTokens: 6144 });
    expect(label.nearCompaction).toBe(near);
  });

  test('with no window, only the count is shown and nothing is near', () => {
    const label = describeSubagentContext({ usedTokens: 1234, windowTokens: 0, compactAtTokens: 0 });
    expect(label.text).toBe('≈1,234 tokens');
    expect(label.nearCompaction).toBe(false);
  });
});
