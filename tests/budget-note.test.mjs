/**
 * The budget note: how much room a model has left, attached to the last tool
 * result of a tool-call turn (src/services/budgetNote.ts).
 *
 * Pure functions only: no network, no server.
 */

import { describe, expect, test } from '@jest/globals';

import {
  attachBudgetNote,
  BUDGET_NOTE_LOW_ROOM_RATIO,
  formatApproxTokens,
  formatBudgetNote,
  formatElapsed,
  stripBudgetNotes,
} from '../src/services/budgetNote.ts';
import { serializeHistoryForSummaryText } from '../src/services/compact/serialize.ts';
import { toWireMessages } from '../src/services/wireMessages.ts';

const base = {
  triggerTokens: 400_000,
  usedTokens: 188_000,
  compactions: 2,
  toolCalls: 47,
  elapsedMs: 38 * 60_000 + 20_000,
};

describe('formatBudgetNote', () => {
  test('states the room, compactions, tool calls and elapsed time', () => {
    expect(formatBudgetNote(base)).toBe(
      '[Budget: ~212k tokens until context compaction · compactions so far: 2 · tool calls: 47 · elapsed: 38 min]'
    );
  });

  test('adds the low-room fact at or under 10% of the room, and not above it', () => {
    const low = formatBudgetNote({
      ...base,
      usedTokens: 400_000 * (1 - BUDGET_NOTE_LOW_ROOM_RATIO),
    });
    expect(low).toContain('under 10% of the room before compaction remains');
    expect(formatBudgetNote({ ...base, usedTokens: 300_000 })).not.toContain('under 10%');
  });

  test('says compaction is due when the trigger is reached, with no invented number', () => {
    const due = formatBudgetNote({ ...base, usedTokens: 450_000 });
    expect(due).toContain('context compaction is due before the next request');
    expect(due).not.toContain('under 10%');
  });

  test.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
    'returns null when the trigger is unknown (%s), rather than inventing a number',
    (triggerTokens) => {
      expect(formatBudgetNote({ ...base, triggerTokens })).toBeNull();
    }
  );

  test('never tells the model to be brief or to stop', () => {
    const note = formatBudgetNote({ ...base, usedTokens: 399_000 });
    expect(note).not.toMatch(/brief|concise|short|stop|wrap up|hurry/i);
  });
});

describe('formatters', () => {
  test.each([
    [212_000, '~212k'],
    [9_940, '~9,900'],
    [49, '~0'],
    [-3, '~0'],
  ])('formatApproxTokens(%s)', (tokens, expected) => {
    expect(formatApproxTokens(tokens)).toBe(expected);
  });

  test.each([
    [10_000, '<1 min'],
    [95_000, '1 min'],
    [38 * 60_000, '38 min'],
    [3_900_000, '1 h 5 min'],
    [7_200_000, '2 h'],
  ])('formatElapsed(%s)', (ms, expected) => {
    expect(formatElapsed(ms)).toBe(expected);
  });
});

describe('attachBudgetNote', () => {
  const block = () => [
    { role: 'tool', content: 'a', tool_call_id: '1' },
    { role: 'tool', content: 'b', tool_call_id: '2' },
  ];

  test('puts ONE note on the LAST tool result only', () => {
    const results = attachBudgetNote(block(), '[Budget: x]');
    expect(results[0].budgetNote).toBeUndefined();
    expect(results[1].budgetNote).toBe('[Budget: x]');
  });

  test('a null note changes nothing', () => {
    const results = block();
    expect(attachBudgetNote(results, null)).toBe(results);
    expect(results.every((m) => m.budgetNote === undefined)).toBe(true);
  });
});

describe('toWireMessages', () => {
  test('folds the note into the tool result text and drops the field', () => {
    const history = [
      { role: 'user', content: 'go' },
      { role: 'tool', content: 'RESULT', tool_call_id: '1', budgetNote: '[Budget: x]' },
    ];
    const wire = toWireMessages(history);
    expect(wire[1].content).toBe('RESULT\n\n[Budget: x]');
    expect('budgetNote' in wire[1]).toBe(false);
    // The caller's own history is never mutated.
    expect(history[1].content).toBe('RESULT');
    expect(history[1].budgetNote).toBe('[Budget: x]');
  });

  test('returns the same array when nothing carries a note', () => {
    const history = [{ role: 'user', content: 'go' }];
    expect(toWireMessages(history)).toBe(history);
  });
});

describe('stripBudgetNotes', () => {
  test('removes every note and keeps everything else', () => {
    const history = [
      { role: 'user', content: 'go' },
      { role: 'tool', content: 'R', tool_call_id: '1', budgetNote: '[Budget: x]' },
    ];
    const stripped = stripBudgetNotes(history);
    expect(stripped[1]).toEqual({ role: 'tool', content: 'R', tool_call_id: '1' });
    expect(stripped[0]).toBe(history[0]);
  });

  test('returns the same array when there is nothing to strip', () => {
    const history = [{ role: 'user', content: 'go' }];
    expect(stripBudgetNotes(history)).toBe(history);
  });
});

describe('compaction never reads the note', () => {
  test('the summariser input carries the tool result but not the note', () => {
    const history = [
      { role: 'user', content: 'research this' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: '1', function: { name: 'web_search', arguments: { queries: ['q'] } } }],
      },
      {
        role: 'tool',
        content: 'RESULT TEXT',
        tool_call_id: '1',
        budgetNote: '[Budget: SECRETNOTE]',
      },
    ];
    const text = serializeHistoryForSummaryText(history);
    expect(text).toContain('RESULT TEXT');
    expect(text).not.toContain('SECRETNOTE');
  });
});

describe('the delegation hint', () => {
  const note = (usedTokens, canDelegate = true) =>
    formatBudgetNote({
      triggerTokens: 100_000,
      usedTokens,
      compactions: 0,
      toolCalls: 1,
      elapsedMs: 0,
      canDelegate,
    });

  test.each([
    ['appears from 40% of the trigger', 40_000, true, true],
    ['is absent below that', 39_999, true, false],
    ['is absent once compaction is due', 100_000, true, false],
    ['is absent without run_subagents', 80_000, false, false],
  ])('%s', (_name, used, canDelegate, shown) => {
    expect(note(used, canDelegate).includes('run_subagents')).toBe(shown);
  });
});
