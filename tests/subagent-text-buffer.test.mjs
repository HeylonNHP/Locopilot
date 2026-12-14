/**
 * The sub-agent text buffer (src/app/lib/subagentTextBuffer.ts): how a
 * sub-agent's streamed pieces are joined before they reach the store.
 *
 * Regression focus: the buffer used to restart its 50 ms timer on EVERY
 * piece (a debounce), so an agent streaming faster than one piece per 50 ms
 * showed nothing until it paused. The window is now fixed from the first
 * piece. Driven with the manual clock, so no test waits on real time.
 */
import { beforeAll, describe, expect, test } from '@jest/globals';

import { createFakeClock } from './helpers/fakeClock.mjs';

let createSubagentTextBuffer;

beforeAll(async () => {
  ({ createSubagentTextBuffer } = await import('../src/app/lib/subagentTextBuffer.ts'));
});

const WINDOW = 50;

/** One piece of reply text in turn 1, unless the caller says otherwise. */
const piece = (toolCallId, agentId, text, more = {}) => ({
  toolCallId,
  agentId,
  type: 'content',
  turn: 1,
  text,
  ...more,
});

function setup() {
  const clock = createFakeClock();
  const flushed = [];
  const buffer = createSubagentTextBuffer((pending) => flushed.push({ ...pending }), {
    windowMs: WINDOW,
    schedule: clock.schedule,
    cancel: clock.cancel,
  });
  return { clock, flushed, buffer };
}

describe('the window is fixed from the first piece, not restarted', () => {
  test('a stream that never pauses is still dispatched every window', () => {
    const { clock, flushed, buffer } = setup();
    // One piece every 10 ms for 200 ms: the old debounce dispatched nothing.
    for (let i = 0; i < 20; i += 1) {
      buffer.append(7, piece('call-1', 'researcher', `p${i} `));
      clock.advance(10);
    }
    expect(flushed.length).toBeGreaterThanOrEqual(3);
    // Nothing is lost or reordered.
    buffer.flushSession(7);
    expect(flushed.map((f) => f.text).join('')).toBe(
      Array.from({ length: 20 }, (_, i) => `p${i} `).join('')
    );
  });

  test('pieces inside one window are dispatched once, joined', () => {
    const { clock, flushed, buffer } = setup();
    buffer.append(7, piece('call-1', 'a', 'one '));
    clock.advance(20);
    buffer.append(7, piece('call-1', 'a', 'two'));
    expect(flushed).toHaveLength(0);
    clock.advance(30);
    expect(flushed).toEqual([
      {
        toolCallId: 'call-1',
        agentId: 'a',
        sessionId: 7,
        type: 'content',
        turn: 1,
        text: 'one two',
      },
    ]);
    expect(clock.pending()).toBe(0);
  });

  test('an empty piece starts no window', () => {
    const { clock, buffer } = setup();
    buffer.append(7, piece('call-1', 'a', ''));
    expect(clock.pending()).toBe(0);
    expect(buffer.size()).toBe(0);
  });
});

describe('the key is session + tool call + agent', () => {
  test('the same agent id in two calls, or two sessions, never shares text', () => {
    const { clock, flushed, buffer } = setup();
    buffer.append(7, piece('call-1', 'researcher', 'A'));
    buffer.append(7, piece('call-2', 'researcher', 'B'));
    buffer.append(8, piece('call-1', 'researcher', 'C'));
    clock.advance(WINDOW);
    expect(flushed.map((f) => `${f.sessionId}/${f.toolCallId}/${f.text}`).sort()).toEqual([
      '7/call-1/A',
      '7/call-2/B',
      '8/call-1/C',
    ]);
  });
});

describe('ordering against lines and clears', () => {
  test('flushAgent dispatches the agent’s text now and cancels its timer', () => {
    const { clock, flushed, buffer } = setup();
    buffer.append(7, piece('call-1', 'a', 'before the line'));
    buffer.flushAgent(7, 'call-1', 'a');
    expect(flushed.map((f) => f.text)).toEqual(['before the line']);
    expect(clock.pending()).toBe(0);
    clock.advance(WINDOW);
    expect(flushed).toHaveLength(1);
  });

  test('flushAgent touches only that agent', () => {
    const { flushed, buffer } = setup();
    buffer.append(7, piece('call-1', 'a', 'A'));
    buffer.append(7, piece('call-1', 'b', 'B'));
    buffer.flushAgent(7, 'call-1', 'a');
    expect(flushed.map((f) => f.agentId)).toEqual(['a']);
    expect(buffer.size()).toBe(1);
  });

  test('flushAgent with nothing buffered dispatches nothing', () => {
    const { flushed, buffer } = setup();
    buffer.flushAgent(7, 'call-1', 'a');
    expect(flushed).toHaveLength(0);
  });

  test('discardAgent drops the text without dispatching it', () => {
    const { clock, flushed, buffer } = setup();
    buffer.append(7, piece('call-1', 'a', 'failed attempt'));
    buffer.discardAgent(7, 'call-1', 'a');
    clock.advance(WINDOW * 2);
    expect(flushed).toHaveLength(0);
    expect(clock.pending()).toBe(0);
  });
});

describe('the end of a turn and a new chat', () => {
  test('flushSession dispatches that session’s entries and the unowned ones only', () => {
    const { flushed, buffer } = setup();
    buffer.append(7, piece('call-1', 'a', 'mine'));
    buffer.append(undefined, piece('call-1', 'b', 'unowned'));
    buffer.append(8, piece('call-1', 'c', 'other conversation'));
    buffer.flushSession(7);
    expect(flushed.map((f) => f.text).sort()).toEqual(['mine', 'unowned']);
    expect(buffer.size()).toBe(1);
  });

  test('adoptSession re-points a new chat’s text, and its timer flushes into the real session', () => {
    const { clock, flushed, buffer } = setup();
    buffer.append(-1, piece('call-1', 'a', 'typed before the session existed'));
    buffer.adoptSession(-1, 42);
    clock.advance(WINDOW);
    expect(flushed).toEqual([
      {
        toolCallId: 'call-1',
        agentId: 'a',
        sessionId: 42,
        type: 'content',
        turn: 1,
        text: 'typed before the session existed',
      },
    ]);
  });

  test('adoptSession leaves other sessions alone', () => {
    const { flushed, buffer } = setup();
    buffer.append(8, piece('call-1', 'a', 'other'));
    buffer.adoptSession(-1, 42);
    buffer.flushSession(8);
    expect(flushed.map((f) => f.sessionId)).toEqual([8]);
  });

  test('a clash on adoption keeps the re-pointed text first', () => {
    const { clock, flushed, buffer } = setup();
    buffer.append(-1, piece('call-1', 'a', 'first '));
    buffer.append(42, piece('call-1', 'a', 'second'));
    buffer.adoptSession(-1, 42);
    expect(buffer.size()).toBe(1);
    clock.advance(WINDOW);
    expect(flushed.map((f) => f.text)).toEqual(['first second']);
    expect(clock.pending()).toBe(0);
  });
});

describe('one run per agent: a change of kind or turn flushes first (rule 4)', () => {
  test('reasoning then reply text are dispatched as two pieces, in order', () => {
    const { clock, flushed, buffer } = setup();
    buffer.append(7, piece('call-1', 'a', 'think ', { type: 'thinking' }));
    buffer.append(7, piece('call-1', 'a', 'more', { type: 'thinking' }));
    buffer.append(7, piece('call-1', 'a', 'answer'));
    // The reasoning went at once, when the reply text started.
    expect(flushed.map((f) => [f.type, f.text])).toEqual([['thinking', 'think more']]);
    clock.advance(WINDOW);
    expect(flushed.map((f) => [f.type, f.text])).toEqual([
      ['thinking', 'think more'],
      ['content', 'answer'],
    ]);
    expect(clock.pending()).toBe(0);
  });

  test('a new turn flushes the old turn’s text first', () => {
    const { flushed, buffer } = setup();
    buffer.append(7, piece('call-1', 'a', 'one'));
    buffer.append(7, piece('call-1', 'a', 'two', { turn: 2 }));
    buffer.flushSession(7);
    expect(flushed.map((f) => [f.turn, f.text])).toEqual([
      [1, 'one'],
      [2, 'two'],
    ]);
  });

  test('a clash on adoption of different runs dispatches the earlier run first', () => {
    const { clock, flushed, buffer } = setup();
    buffer.append(-1, piece('call-1', 'a', 'thought', { type: 'thinking' }));
    buffer.append(42, piece('call-1', 'a', 'reply'));
    buffer.adoptSession(-1, 42);
    expect(flushed.map((f) => [f.sessionId, f.type, f.text])).toEqual([
      [42, 'thinking', 'thought'],
    ]);
    clock.advance(WINDOW);
    expect(flushed.map((f) => f.text)).toEqual(['thought', 'reply']);
    expect(clock.pending()).toBe(0);
  });
});
