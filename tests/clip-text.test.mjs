/**
 * The display cut of a sub-agent's tool card (src/app/lib/clipText.ts,
 * docs/SUBAGENT_BUBBLES_PLAN.md Phase 2, decision D5): a card shows part of a
 * long text until "Show all", and says what it left out.
 */
import { describe, expect, test } from '@jest/globals';

import {
  clipText,
  describeClip,
  formatToolArguments,
  showAllLabel,
} from '../src/app/lib/clipText.ts';

describe('clipText', () => {
  test('a text within the limit is shown whole', () => {
    expect(clipText('abc', 3, 'start')).toStrictEqual({
      shown: 'abc',
      hiddenChars: 0,
      totalChars: 3,
    });
  });

  test('a result keeps its start', () => {
    expect(clipText('abcdef', 2, 'start')).toStrictEqual({
      shown: 'ab',
      hiddenChars: 4,
      totalChars: 6,
    });
  });

  test('progress keeps its end (the newest lines)', () => {
    expect(clipText('abcdef', 2, 'end').shown).toBe('ef');
  });

  test.each([0, -5, 1.5, Number.NaN])('a limit of %p shows everything, never nothing', (limit) => {
    expect(clipText('abcdef', limit, 'start').shown).toBe('abcdef');
  });
});

describe('what the card says', () => {
  test('the note names the part shown and the full length', () => {
    const view = clipText('x'.repeat(48_113), 2000, 'start');
    expect(describeClip(view, 'start')).toBe('Showing the first 2,000 of 48,113 characters.');
    expect(describeClip(clipText('x'.repeat(9000), 8000, 'end'), 'end')).toBe(
      'Showing the last 8,000 of 9,000 characters.'
    );
    expect(showAllLabel(view)).toBe('Show all (48,113 characters)');
  });
});

describe('formatToolArguments', () => {
  test('JSON is indented', () => {
    expect(formatToolArguments('{"a":1}')).toBe('{\n  "a": 1\n}');
  });

  test.each([['not json'], ['"a string"'], ['42']])('%p is shown as it came', (text) => {
    expect(formatToolArguments(text)).toBe(text);
  });
});
