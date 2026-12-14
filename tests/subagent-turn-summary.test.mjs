/**
 * The one line a folded sub-agent turn shows (src/app/lib/subagentTurnSummary.ts,
 * Phase 3): it says what the turn holds, so a folded turn is never read as empty.
 */
import { describe, expect, test } from '@jest/globals';

import { summariseTurn } from '../src/app/lib/subagentTurnSummary.ts';

const tool = (name, isError) => ({
  kind: 'tool',
  turn: 1,
  callId: '1.0',
  name,
  arguments: '{}',
  progress: '',
  ...(isError === undefined ? {} : { result: { text: 'r', isError } }),
});

describe('summariseTurn', () => {
  test.each([
    [
      'reasoning and text',
      [
        { kind: 'thinking', turn: 1, text: 'hmm' },
        { kind: 'text', turn: 1, text: 'hi' },
      ],
      'reasoning · text',
    ],
    ['one tool', [tool('web_search', false)], '1 tool call (web_search)'],
    [
      'tools named once each, with failures counted',
      [tool('web_search', false), tool('fetch_url', true), tool('web_search', false)],
      '3 tool calls (web_search, fetch_url), 1 failed',
    ],
    ['a running tool is not a failure', [tool('run_command')], '1 tool call (run_command)'],
    [
      'notices by tone',
      [
        { kind: 'notice', turn: 1, text: 'a', tone: 'error' },
        { kind: 'notice', turn: 1, text: 'b', tone: 'warning' },
        { kind: 'notice', turn: 1, text: 'c', tone: 'warning' },
        { kind: 'notice', turn: 1, text: 'd', tone: 'info' },
      ],
      '1 error · 2 warnings · 1 note',
    ],
    [
      'blank reasoning and text count as nothing',
      [
        { kind: 'thinking', turn: 1, text: ' ' },
        { kind: 'text', turn: 1, text: '\n' },
      ],
      'nothing shown',
    ],
    ['no steps', [], 'nothing shown'],
  ])('%s', (_name, steps, expected) => {
    expect(summariseTurn(steps)).toBe(expected);
  });
});
