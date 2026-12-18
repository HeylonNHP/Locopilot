/**
 * "Same as main model" for the COMPACTION model's reasoning level: the one
 * choice that is not a level. It must resolve to the main level, never reach
 * an adapter, be accepted only on the compaction fields, and be pinned by a new
 * conversation whose default is it.
 */
import { describe, expect, test } from '@jest/globals';

import {
  resolveCreationSelection,
  validateSessionSelectionPatch,
} from '../src/services/sessionSelection.ts';
import {
  isCompactionReasoningEffort,
  isReasoningEffort,
  REASONING_EFFORTS,
  resolveCompactionReasoningEffort,
  SAME_AS_MAIN_REASONING,
} from '../src/types/chatConfig.ts';

describe('the sentinel is not a reasoning level', () => {
  test('it is never accepted as a main level', () => {
    expect(isReasoningEffort(SAME_AS_MAIN_REASONING)).toBe(false);
    expect(REASONING_EFFORTS).not.toContain(SAME_AS_MAIN_REASONING);
  });

  test('the compaction guard takes the sentinel and every real level', () => {
    expect(isCompactionReasoningEffort(SAME_AS_MAIN_REASONING)).toBe(true);
    for (const level of REASONING_EFFORTS) {
      expect(isCompactionReasoningEffort(level)).toBe(true);
    }
    expect(isCompactionReasoningEffort('sometimes')).toBe(false);
    expect(isCompactionReasoningEffort(null)).toBe(false);
  });
});

describe('resolveCompactionReasoningEffort', () => {
  test.each(REASONING_EFFORTS)('same-as-main follows a main level of %s', (main) => {
    expect(resolveCompactionReasoningEffort(SAME_AS_MAIN_REASONING, main)).toBe(main);
  });

  test.each(REASONING_EFFORTS)('a fixed compaction level of %s ignores the main level', (level) => {
    expect(resolveCompactionReasoningEffort(level, 'high')).toBe(level);
    expect(resolveCompactionReasoningEffort(level, 'off')).toBe(level);
  });
});

describe('validation of the compaction field only', () => {
  test('a session patch may pin the compaction level to same-as-main', () => {
    const patch = validateSessionSelectionPatch({
      compactionReasoningEffort: SAME_AS_MAIN_REASONING,
    });
    expect(typeof patch).not.toBe('string');
    expect(patch.compactionReasoningEffort).toBe(SAME_AS_MAIN_REASONING);
  });

  test('the main reasoning field still refuses the sentinel, with its old message', () => {
    const result = validateSessionSelectionPatch({ reasoningEffort: SAME_AS_MAIN_REASONING });
    expect(typeof result).toBe('string');
    expect(result).toContain('reasoningEffort must be one of: default, off, none');
    expect(result).not.toContain(SAME_AS_MAIN_REASONING);
  });

  test('an unknown compaction value is refused and names the sentinel', () => {
    const result = validateSessionSelectionPatch({ compactionReasoningEffort: 'sometimes' });
    expect(typeof result).toBe('string');
    expect(result).toContain(SAME_AS_MAIN_REASONING);
  });

  test('a new conversation whose default is same-as-main pins the sentinel', () => {
    const selection = resolveCreationSelection(
      {
        model: 'm',
        providerId: null,
        compaction: { kind: 'inherit-default' },
        reasoningEffort: null,
        compactionReasoningEffort: null,
      },
      { reasoningEffort: 'high', compactionReasoningEffort: SAME_AS_MAIN_REASONING }
    );
    expect(selection.compactionReasoningEffort).toBe(SAME_AS_MAIN_REASONING);
    expect(selection.reasoningEffort).toBe('high');
  });
});

describe('lazy creation keeps the compaction choice as chosen', () => {
  const base = {
    model: 'm',
    providerId: null,
    compaction: { kind: 'inherit-default' },
    reasoningEffort: null,
    compactionReasoningEffort: null,
  };

  test('a same-as-main default is pinned as the sentinel, not a level', () => {
    const out = resolveCreationSelection(base, {
      reasoningEffort: 'high',
      compactionReasoningEffort: SAME_AS_MAIN_REASONING,
    });
    expect(out.compactionReasoningEffort).toBe(SAME_AS_MAIN_REASONING);
    expect(out.reasoningEffort).toBe('high');
  });

  test('an explicit pin wins over the default', () => {
    const out = resolveCreationSelection(
      { ...base, reasoningEffort: 'low', compactionReasoningEffort: 'high' },
      { reasoningEffort: 'max', compactionReasoningEffort: SAME_AS_MAIN_REASONING }
    );
    expect(out.reasoningEffort).toBe('low');
    expect(out.compactionReasoningEffort).toBe('high');
  });

  test('no pin and no default resolves to off', () => {
    const out = resolveCreationSelection(base, {});
    expect(out.reasoningEffort).toBe('off');
    expect(out.compactionReasoningEffort).toBe('off');
  });
});
