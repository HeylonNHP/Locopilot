import { describe, expect, test } from '@jest/globals';

import {
  computeCompactionReserveTokens,
  computeCompactionTriggerTokens,
} from '@/services/compact/budget';
import {
  buildContextBreakdown,
  computeTurnContextBreakdown,
  parseStoredContextBreakdown,
  splitToolsByKind,
} from '@/services/contextBreakdown';
import { isContextBreakdown } from '@/types/contextBreakdown';

/** The sum of the slice tokens, with `other` included. */
function sliceSum(breakdown) {
  return breakdown.slices.reduce((sum, slice) => sum + slice.tokens, 0);
}

function tokens(breakdown, key) {
  return breakdown.slices.find((slice) => slice.key === key)?.tokens;
}

function parts(overrides = {}) {
  return {
    messages: 100,
    systemPrompt: 50,
    skills: 10,
    systemTools: 20,
    mcpTools: 5,
    ...overrides,
  };
}

describe('buildContextBreakdown — reconciliation', () => {
  test('slices sum to the provider-counted usedTokens and add no residual when they already match', () => {
    const breakdown = buildContextBreakdown({
      parts: parts(),
      usedTokens: 185,
      limitTokens: 100_000,
    });

    expect(breakdown.usedTokens).toBe(185);
    expect(sliceSum(breakdown)).toBe(185);
    expect(tokens(breakdown, 'other')).toBe(0);
    expect(tokens(breakdown, 'messages')).toBe(100);
    expect(tokens(breakdown, 'systemPrompt')).toBe(50);
    expect(tokens(breakdown, 'skills')).toBe(10);
    expect(tokens(breakdown, 'systemTools')).toBe(20);
    expect(tokens(breakdown, 'mcpTools')).toBe(5);
    expect(breakdown.estimated).toBe(false);
  });

  test('an undershoot becomes the Other row (provider framing the slices cannot see)', () => {
    const breakdown = buildContextBreakdown({
      parts: parts(),
      usedTokens: 220,
      limitTokens: 100_000,
    });

    expect(breakdown.usedTokens).toBe(220);
    expect(sliceSum(breakdown)).toBe(220);
    expect(tokens(breakdown, 'other')).toBe(35);
    // Every measured slice is untouched by the residual.
    expect(tokens(breakdown, 'messages')).toBe(100);
  });

  test('an overshoot scales every slice down so the rows sum to usedTokens exactly', () => {
    const breakdown = buildContextBreakdown({
      parts: parts({ messages: 200, systemPrompt: 100 }),
      usedTokens: 150,
      limitTokens: 100_000,
    });

    expect(breakdown.usedTokens).toBe(150);
    expect(sliceSum(breakdown)).toBe(150);
    expect(tokens(breakdown, 'other')).toBe(0);
    expect(tokens(breakdown, 'messages')).toBeLessThan(200);
    expect(tokens(breakdown, 'systemPrompt')).toBeLessThan(100);
  });

  test('overshoot rounding never loses tokens: the largest slice absorbs the remainder', () => {
    const breakdown = buildContextBreakdown({
      parts: parts({
        messages: 100,
        systemPrompt: 100,
        skills: 100,
        systemTools: 100,
        mcpTools: 100,
      }),
      usedTokens: 7,
      limitTokens: 100_000,
    });

    expect(sliceSum(breakdown)).toBe(7);
    expect(tokens(breakdown, 'other')).toBe(0);
  });

  test('no provider count: usedTokens derives from the slices and the snapshot is marked estimated', () => {
    const breakdown = buildContextBreakdown({
      parts: parts(),
      usedTokens: 0,
      limitTokens: 100_000,
    });

    expect(breakdown.usedTokens).toBe(185);
    expect(sliceSum(breakdown)).toBe(185);
    expect(breakdown.estimated).toBe(true);
    expect(tokens(breakdown, 'other')).toBe(0);
  });

  test('negative, fractional and non-finite part counts are sanitised', () => {
    const breakdown = buildContextBreakdown({
      parts: { messages: -5, systemPrompt: 10.9, skills: Number.NaN, systemTools: 20, mcpTools: 0 },
      usedTokens: 40,
      limitTokens: 100_000,
    });

    expect(tokens(breakdown, 'messages')).toBe(0);
    expect(tokens(breakdown, 'systemPrompt')).toBe(10);
    expect(tokens(breakdown, 'skills')).toBe(0);
    expect(sliceSum(breakdown)).toBe(40);
    expect(tokens(breakdown, 'other')).toBe(10);
  });
});

describe('buildContextBreakdown — window partition', () => {
  test('used + buffer + free === limit for a normal window', () => {
    const limit = 100_000;
    const breakdown = buildContextBreakdown({
      parts: parts(),
      usedTokens: 10_000,
      limitTokens: limit,
    });

    expect(breakdown.limitTokens).toBe(limit);
    expect(breakdown.reserveTokens).toBe(computeCompactionReserveTokens(limit));
    expect(breakdown.triggerTokens).toBe(computeCompactionTriggerTokens(limit));
    expect(breakdown.bufferTokens).toBe(breakdown.reserveTokens);
    expect(breakdown.usedTokens + breakdown.bufferTokens + breakdown.freeTokens).toBe(limit);
  });

  test('the buffer shrinks to fit a nearly full window and free space stays 0, never negative', () => {
    const limit = 1000;
    const breakdown = buildContextBreakdown({
      parts: parts(),
      usedTokens: 950,
      limitTokens: limit,
    });

    expect(breakdown.usedTokens).toBe(950);
    expect(breakdown.bufferTokens).toBe(50);
    expect(breakdown.freeTokens).toBe(0);
    expect(breakdown.usedTokens + breakdown.bufferTokens + breakdown.freeTokens).toBe(limit);
  });

  test('an over-limit turn clamps both buffer and free to 0', () => {
    const breakdown = buildContextBreakdown({
      parts: parts(),
      usedTokens: 1500,
      limitTokens: 1000,
    });

    expect(breakdown.bufferTokens).toBe(0);
    expect(breakdown.freeTokens).toBe(0);
    expect(sliceSum(breakdown)).toBe(1500);
  });

  test('the 8192 window fires compaction at 6144 (6144 = 8192 - 2048 reserve)', () => {
    const breakdown = buildContextBreakdown({
      parts: parts(),
      usedTokens: 100,
      limitTokens: 8192,
    });

    expect(breakdown.reserveTokens).toBe(2048);
    expect(breakdown.triggerTokens).toBe(6144);
  });

  test('an unknown window (0) yields no buffer, trigger or free space', () => {
    const breakdown = buildContextBreakdown({
      parts: parts(),
      usedTokens: 185,
      limitTokens: 0,
    });

    expect(breakdown.limitTokens).toBe(0);
    expect(breakdown.reserveTokens).toBe(0);
    expect(breakdown.triggerTokens).toBe(0);
    expect(breakdown.bufferTokens).toBe(0);
    expect(breakdown.freeTokens).toBe(0);
    expect(sliceSum(breakdown)).toBe(185);
  });

  test('slices are always in display order and cover every key', () => {
    const breakdown = buildContextBreakdown({
      parts: parts(),
      usedTokens: 185,
      limitTokens: 100_000,
    });

    expect(breakdown.slices.map((slice) => slice.key)).toEqual([
      'messages',
      'systemPrompt',
      'skills',
      'systemTools',
      'mcpTools',
      'other',
    ]);
  });
});

describe('computeTurnContextBreakdown — measuring a turn', () => {
  const tool = (name) => ({ function: { name, description: `${name} description` } });

  const turn = (overrides = {}) => ({
    model: 'context-breakdown-test-model',
    systemPrompt: 'You are Locopilot, a helpful AI assistant.\nSome standing instructions.',
    conversationMessages: [
      { role: 'user', content: 'Hello there, how are you today?' },
      { role: 'assistant', content: 'I am well, thank you for asking.' },
    ],
    tools: [tool('run_command'), tool('read_file'), tool('mcp__github__list_issues')],
    limitTokens: 32_768,
    usedTokens: 500,
    ...overrides,
  });

  test('the measured slices reconcile against the provider prompt count', () => {
    const breakdown = computeTurnContextBreakdown(turn());

    expect(breakdown.usedTokens).toBe(500);
    expect(sliceSum(breakdown)).toBe(500);
    expect(breakdown.estimated).toBe(false);
    // Every measured slice landed somewhere, and the MCP tool is its own row.
    // (The prompt is short enough that the environment's skills text may take
    // it all, so the prompt and skills rows are checked together.)
    expect(tokens(breakdown, 'messages')).toBeGreaterThan(0);
    expect(tokens(breakdown, 'systemPrompt') + tokens(breakdown, 'skills')).toBeGreaterThan(0);
    expect(tokens(breakdown, 'systemTools')).toBeGreaterThan(0);
    expect(tokens(breakdown, 'mcpTools')).toBeGreaterThan(0);
    expect(breakdown.limitTokens).toBe(32_768);
    expect(breakdown.reserveTokens).toBe(computeCompactionReserveTokens(32_768));
  });

  test('with no provider count the snapshot is an estimate derived from the slices', () => {
    const breakdown = computeTurnContextBreakdown(turn({ usedTokens: 0 }));

    expect(breakdown.estimated).toBe(true);
    expect(breakdown.usedTokens).toBeGreaterThan(0);
    expect(sliceSum(breakdown)).toBe(breakdown.usedTokens);
  });

  test('an empty system prompt and no tools measure as zero slices', () => {
    const breakdown = computeTurnContextBreakdown(
      turn({ systemPrompt: '', tools: [], usedTokens: 0 })
    );

    expect(tokens(breakdown, 'systemPrompt')).toBe(0);
    expect(tokens(breakdown, 'skills')).toBe(0);
    expect(tokens(breakdown, 'systemTools')).toBe(0);
    expect(tokens(breakdown, 'mcpTools')).toBe(0);
    expect(tokens(breakdown, 'messages')).toBeGreaterThan(0);
  });
});

describe('splitToolsByKind', () => {
  const tool = (name) => ({ function: { name } });

  test('namespaced MCP tools go to mcpTools, every other tool to systemTools', () => {
    const { systemTools, mcpTools } = splitToolsByKind([
      tool('run_command'),
      tool('mcp__github__list_issues'),
      tool('mcp_call'),
      tool('search_mcp_tools'),
      tool('mcp__fs__read_file'),
    ]);

    expect(systemTools.map((t) => t.function.name)).toEqual([
      'run_command',
      'mcp_call',
      'search_mcp_tools',
    ]);
    expect(mcpTools.map((t) => t.function.name)).toEqual([
      'mcp__github__list_issues',
      'mcp__fs__read_file',
    ]);
  });

  test('empty input yields two empty lists', () => {
    expect(splitToolsByKind([])).toEqual({ systemTools: [], mcpTools: [] });
  });
});

describe('isContextBreakdown', () => {
  const valid = buildContextBreakdown({ parts: parts(), usedTokens: 185, limitTokens: 100_000 });

  test('accepts a snapshot the builder produced', () => {
    expect(isContextBreakdown(valid)).toBe(true);
    expect(isContextBreakdown(structuredClone(valid))).toBe(true);
  });

  test.each([
    ['null', null],
    ['a number', 5],
    ['a string', 'snapshot'],
    ['an array', []],
    ['missing slices', { ...valid, slices: undefined }],
    ['a non-boolean estimated flag', { ...valid, estimated: 'yes' }],
    ['a non-finite token count', { ...valid, usedTokens: Number.NaN }],
    ['a non-finite free count', { ...valid, freeTokens: Number.POSITIVE_INFINITY }],
    ['a non-object slice', { ...valid, slices: ['messages'] }],
    ['an unknown slice key', { ...valid, slices: [{ key: 'bogus', tokens: 1 }] }],
    ['a non-numeric slice count', { ...valid, slices: [{ key: 'messages', tokens: '10' }] }],
  ])('%s is rejected', (_label, value) => {
    expect(isContextBreakdown(value)).toBe(false);
  });
});

describe('parseStoredContextBreakdown', () => {
  const valid = buildContextBreakdown({ parts: parts(), usedTokens: 185, limitTokens: 100_000 });

  test('round-trips a stored snapshot', () => {
    expect(parseStoredContextBreakdown(JSON.stringify(valid))).toEqual(valid);
  });

  test.each([
    ['null', null],
    ['undefined', undefined],
    ['empty string', ''],
    ['invalid JSON', '{not json'],
    ['a JSON array', '[]'],
    ['missing fields', JSON.stringify({ usedTokens: 1 })],
    ['an unknown slice key', JSON.stringify({ ...valid, slices: [{ key: 'bogus', tokens: 1 }] })],
  ])('%s reads as null', (_label, raw) => {
    expect(parseStoredContextBreakdown(raw)).toBeNull();
  });
});
