import { describe, expect, test } from '@jest/globals';

import {
  CONTEXT_SLICE_LABELS,
  contextBarSegments,
  contextRows,
  contextTriggerPct,
  formatShare,
  formatTokenCount,
} from '@/app/lib/contextUsageFormat';
import { buildContextBreakdown } from '@/services/contextBreakdown';

function makeBreakdown(overrides = {}) {
  return {
    usedTokens: 58_100,
    limitTokens: 1_000_000,
    estimated: false,
    slices: [
      { key: 'messages', tokens: 13_900 },
      { key: 'systemPrompt', tokens: 6000 },
      { key: 'skills', tokens: 682 },
      { key: 'systemTools', tokens: 11_800 },
      { key: 'mcpTools', tokens: 16_100 },
      { key: 'other', tokens: 9618 },
    ],
    bufferTokens: 46_340,
    reserveTokens: 46_340,
    triggerTokens: 953_660,
    freeTokens: 895_560,
    ...overrides,
  };
}

describe('formatTokenCount', () => {
  test.each([
    [0, '0'],
    [682, '682'],
    [999, '999'],
    [1000, '1.0k'],
    [13_900, '13.9k'],
    [58_100, '58.1k'],
    [934_600, '934.6k'],
    [999_949, '999.9k'],
    [999_950, '1.0M'],
    [1_000_000, '1.0M'],
    [2_500_000, '2.5M'],
    [-5, '0'],
    [Number.NaN, '0'],
  ])('%p → %p', (input, expected) => {
    expect(formatTokenCount(input)).toBe(expected);
  });
});

describe('formatShare', () => {
  test('a normal share is one decimal percent', () => {
    expect(formatShare(13_900, 1_000_000)).toBe('1.4%');
    expect(formatShare(58_200, 200_000)).toBe('29.1%');
  });

  test('zero is 0.0%', () => {
    expect(formatShare(0, 1000)).toBe('0.0%');
  });

  test('a tiny non-zero share is <0.1% rather than 0.0%', () => {
    expect(formatShare(1, 1_000_000)).toBe('<0.1%');
  });

  test('an unknown window is an em dash, never a percentage', () => {
    expect(formatShare(100, 0)).toBe('—');
    expect(formatShare(100, Number.NaN)).toBe('—');
  });
});

describe('contextBarSegments', () => {
  test('segments follow display order and then the buffer, sized against the window', () => {
    const breakdown = makeBreakdown();
    const segments = contextBarSegments(breakdown);

    expect(segments.map((s) => s.key)).toEqual([
      'messages',
      'systemPrompt',
      'skills',
      'systemTools',
      'mcpTools',
      'other',
      'buffer',
    ]);
    const total = segments.reduce((sum, s) => sum + s.widthPct, 0);
    expect(total).toBeCloseTo(((58_100 + 46_340) / 1_000_000) * 100, 5);
    const messages = segments.find((s) => s.key === 'messages');
    expect(messages.widthPct).toBeCloseTo(1.39, 5);
  });

  test('zero-token slices are omitted', () => {
    const breakdown = makeBreakdown({
      slices: [
        { key: 'messages', tokens: 500 },
        { key: 'systemPrompt', tokens: 0 },
      ],
    });
    expect(contextBarSegments(breakdown).map((s) => s.key)).toEqual(['messages', 'buffer']);
  });

  test('an over-limit turn is clamped to the track, never overflowing 100%', () => {
    const breakdown = makeBreakdown({
      usedTokens: 2_000_000,
      limitTokens: 1_000_000,
      slices: [{ key: 'messages', tokens: 2_000_000 }],
      bufferTokens: 0,
    });
    const segments = contextBarSegments(breakdown);
    expect(segments).toEqual([{ key: 'messages', widthPct: 100 }]);
    expect(segments.reduce((sum, s) => sum + s.widthPct, 0)).toBe(100);
  });

  test('an unknown window yields no segments', () => {
    expect(contextBarSegments(makeBreakdown({ limitTokens: 0 }))).toEqual([]);
  });
});

describe('contextTriggerPct', () => {
  test('places the trigger where the compaction gate sits', () => {
    const pct = contextTriggerPct(makeBreakdown());
    expect(pct).toBeCloseTo(95.366, 3);
  });

  test('returns null when there is no usable trigger or window', () => {
    expect(contextTriggerPct(makeBreakdown({ limitTokens: 0 }))).toBeNull();
    expect(contextTriggerPct(makeBreakdown({ triggerTokens: 0 }))).toBeNull();
  });
});

describe('contextRows', () => {
  test('lists every non-zero slice, then buffer and free space', () => {
    const rows = contextRows(makeBreakdown());
    expect(rows.map((row) => row.key)).toEqual([
      'messages',
      'systemPrompt',
      'skills',
      'systemTools',
      'mcpTools',
      'other',
      'buffer',
      'free',
    ]);
    expect(rows.find((row) => row.key === 'messages')).toMatchObject({
      label: 'Messages',
      tokens: 13_900,
      share: '1.4%',
    });
    expect(rows.find((row) => row.key === 'buffer').label).toBe('Autocompact buffer');
    expect(rows.find((row) => row.key === 'free').label).toBe('Free space');
  });

  test('zero-token slices are hidden except Messages', () => {
    const rows = contextRows(
      makeBreakdown({
        slices: [
          { key: 'messages', tokens: 0 },
          { key: 'systemPrompt', tokens: 0 },
          { key: 'skills', tokens: 0 },
          { key: 'systemTools', tokens: 100 },
          { key: 'mcpTools', tokens: 0 },
          { key: 'other', tokens: 0 },
        ],
      })
    );
    expect(rows.map((row) => row.key)).toEqual(['messages', 'systemTools', 'buffer', 'free']);
  });

  test('an unknown window hides buffer and free space and shows an em dash share', () => {
    const rows = contextRows(makeBreakdown({ limitTokens: 0, bufferTokens: 0, freeTokens: 0 }));
    expect(rows.map((row) => row.key)).toEqual([
      'messages',
      'systemPrompt',
      'skills',
      'systemTools',
      'mcpTools',
      'other',
    ]);
    expect(rows[0].share).toBe('—');
  });
});

describe('integration with buildContextBreakdown', () => {
  test('the rows of a real snapshot always sum to the headline', () => {
    const breakdown = buildContextBreakdown({
      parts: { messages: 1000, systemPrompt: 400, skills: 50, systemTools: 300, mcpTools: 120 },
      usedTokens: 2000,
      limitTokens: 32_768,
    });
    const rows = contextRows(breakdown).filter((row) => row.key !== 'buffer' && row.key !== 'free');
    const sum = rows.reduce((total, row) => total + row.tokens, 0);
    expect(sum).toBe(breakdown.usedTokens);
  });

  test('labels exist for every slice key', () => {
    expect(Object.keys(CONTEXT_SLICE_LABELS).sort()).toEqual([
      'mcpTools',
      'messages',
      'other',
      'skills',
      'systemPrompt',
      'systemTools',
    ]);
  });
});
