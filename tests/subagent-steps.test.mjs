/**
 * The sub-agent step rules (src/services/subagentSteps.ts), which the server's
 * trace book and the page's store share, and the round trip a trace makes
 * between them: sanitised and saved, read back, sent back in a request.
 * docs/SUBAGENT_BUBBLES_PLAN.md, Phase 1.
 */

import { describe, expect, test } from '@jest/globals';

import { isChatMessage } from '../src/services/chatMessageGuard.ts';
import {
  applySubagentStepEvent,
  applyToTrace,
  lastTurnOf,
  normaliseSubagentSteps,
  normaliseSubagentTrace,
} from '../src/services/subagentSteps.ts';
import { SubagentTraceBook } from '../src/services/subagentTraces.ts';
import { sanitizeChatMessage } from '../src/services/textUtils.ts';

const apply = (events, start = []) =>
  events.reduce((steps, event) => applySubagentStepEvent(steps, event), start);
const chunk = (type, text, turn) => ({ kind: 'chunk', type, text, turn });
const line = (text, turn, tone) => ({ kind: 'line', text, turn, ...(tone ? { tone } : {}) });

describe('applySubagentStepEvent', () => {
  test('pieces of one kind and turn extend the last step', () => {
    expect(apply([chunk('content', 'Hel', 1), chunk('content', 'lo', 1)])).toStrictEqual([
      { kind: 'text', turn: 1, text: 'Hello' },
    ]);
  });

  test('a change of kind starts a new step: reasoning and reply never merge', () => {
    expect(
      apply([chunk('thinking', 'hmm', 1), chunk('content', 'Answer', 1), chunk('thinking', '!', 1)])
    ).toStrictEqual([
      { kind: 'thinking', turn: 1, text: 'hmm' },
      { kind: 'text', turn: 1, text: 'Answer' },
      { kind: 'thinking', turn: 1, text: '!' },
    ]);
  });

  test('a change of turn starts a new step', () => {
    expect(apply([chunk('content', 'one', 1), chunk('content', 'two', 2)])).toStrictEqual([
      { kind: 'text', turn: 1, text: 'one' },
      { kind: 'text', turn: 2, text: 'two' },
    ]);
  });

  test('lines of one turn and tone are one notice, joined by newlines', () => {
    expect(apply([line('a', 1), line('b', 1), line('c', 1, 'warning')])).toStrictEqual([
      { kind: 'notice', turn: 1, text: 'a\nb', tone: 'info' },
      { kind: 'notice', turn: 1, text: 'c', tone: 'warning' },
    ]);
  });

  test('a write with no turn joins the latest turn (0 before anything)', () => {
    expect(apply([line('batch line')])).toStrictEqual([
      { kind: 'notice', turn: 0, text: 'batch line', tone: 'info' },
    ]);
    expect(apply([chunk('content', 'x', 3), line('after')]).at(-1).turn).toBe(3);
    expect(lastTurnOf([])).toBe(0);
  });

  test('dropTurn removes that turn’s thinking and text, and keeps its notices and other turns', () => {
    const steps = apply([
      chunk('content', 'kept', 1),
      line('⚡ compacting', 2),
      chunk('thinking', 'lost', 2),
      chunk('content', 'lost too', 2),
    ]);
    expect(apply([{ kind: 'dropTurn', turn: 2 }], steps)).toStrictEqual([
      { kind: 'text', turn: 1, text: 'kept' },
      { kind: 'notice', turn: 2, text: '⚡ compacting', tone: 'info' },
    ]);
  });

  test('a re-issued turn has its own number, so a repeated drop never reaches it', () => {
    let steps = apply([chunk('content', 'failed', 2), line('↻ retrying', 2)]);
    steps = apply([{ kind: 'dropTurn', turn: 2 }, chunk('content', 'retry', 3)], steps);
    steps = apply([{ kind: 'dropTurn', turn: 2 }], steps); // a replayed clear
    expect(steps).toStrictEqual([
      { kind: 'notice', turn: 2, text: '↻ retrying', tone: 'info' },
      { kind: 'text', turn: 3, text: 'retry' },
    ]);
  });

  test('an event that changes nothing returns the SAME array', () => {
    const steps = apply([chunk('content', 'x', 1)]);
    expect(applySubagentStepEvent(steps, chunk('content', '', 1))).toBe(steps);
    expect(applySubagentStepEvent(steps, line('', 1))).toBe(steps);
    expect(applySubagentStepEvent(steps, { kind: 'dropTurn', turn: 9 })).toBe(steps);
  });

  test('an update replaces only the last step: earlier steps keep their identity', () => {
    const steps = apply([chunk('thinking', 'a', 1), chunk('content', 'b', 1)]);
    const next = applySubagentStepEvent(steps, chunk('content', 'c', 1));
    expect(next).not.toBe(steps);
    expect(next[0]).toBe(steps[0]);
    expect(next[1]).toStrictEqual({ kind: 'text', turn: 1, text: 'bc' });
  });

  test('applyToTrace keeps the trace when nothing changed and keeps its other fields', () => {
    const trace = { agentId: 'a', steps: [], contextUsage: { usedTokens: 1 } };
    expect(applyToTrace(trace, chunk('content', '', 1))).toBe(trace);
    const next = applyToTrace(trace, chunk('content', 'x', 1));
    expect(next.contextUsage).toBe(trace.contextUsage);
    expect(next.steps).toHaveLength(1);
  });
});

describe('reading steps from untrusted input', () => {
  test('unknown kinds and malformed steps are dropped; the rest is kept in order', () => {
    expect(
      normaliseSubagentSteps([
        { kind: 'text', turn: 1, text: 'a' },
        { kind: 'hologram', turn: 1, text: 'from a newer build' },
        { kind: 'text', turn: -1, text: 'bad turn' },
        { kind: 'text', turn: 1.5, text: 'bad turn' },
        { kind: 'notice', turn: 1, text: 'n', tone: 'shouting' },
        null,
        'text',
        { kind: 'thinking', turn: 2, text: 'b' },
      ])
    ).toStrictEqual([
      { kind: 'text', turn: 1, text: 'a' },
      { kind: 'notice', turn: 1, text: 'n', tone: 'info' },
      { kind: 'thinking', turn: 2, text: 'b' },
    ]);
  });

  test('a tool step keeps its result only when the result is well formed', () => {
    const base = {
      kind: 'tool',
      turn: 1,
      callId: 'c',
      name: 'read_file',
      arguments: '{}',
      progress: '',
    };
    expect(
      normaliseSubagentSteps([{ ...base, result: { preview: 'p', totalChars: 9, isError: false } }])
    ).toStrictEqual([{ ...base, result: { preview: 'p', totalChars: 9, isError: false } }]);
    expect(normaliseSubagentSteps([{ ...base, result: { preview: 'p' } }])).toStrictEqual([base]);
  });

  test.each([
    ['steps only', { agentId: 'a', steps: [] }, { agentId: 'a', steps: [] }],
    ['legacy content only', { agentId: 'a', content: 'old' }, { agentId: 'a', content: 'old' }],
    [
      'a final turn',
      { agentId: 'a', steps: [], finalTurn: 3 },
      { agentId: 'a', steps: [], finalTurn: 3 },
    ],
    ['neither', { agentId: 'a' }, null],
    ['no agent id', { steps: [] }, null],
  ])('normaliseSubagentTrace: %s', (_label, input, expected) => {
    expect(normaliseSubagentTrace(input)).toStrictEqual(expected);
  });
});

describe('a trace with steps survives the round trip', () => {
  const trace = {
    agentId: 'researcher',
    steps: [
      { kind: 'thinking', turn: 1, text: 'plan<|endoftext|>' },
      { kind: 'text', turn: 1, text: 'Found it.' },
      { kind: 'notice', turn: 1, text: '⚠ slow', tone: 'warning' },
    ],
    finalTurn: 1,
  };
  const message = {
    role: 'tool',
    content: 'done',
    tool_call_id: 'call-1',
    subagentTraces: [trace],
  };

  test('sanitise → save (JSON) → load → send back: the steps are kept, cleaned, and accepted', () => {
    const saved = JSON.stringify(sanitizeChatMessage(message).subagentTraces);
    const loaded = JSON.parse(saved).map((item) => normaliseSubagentTrace(item));
    expect(loaded).toStrictEqual([
      {
        agentId: 'researcher',
        steps: [
          { kind: 'thinking', turn: 1, text: 'plan' },
          { kind: 'text', turn: 1, text: 'Found it.' },
          { kind: 'notice', turn: 1, text: '⚠ slow', tone: 'warning' },
        ],
        finalTurn: 1,
      },
    ]);
    // The page sends its copy back with the next request: it must be accepted.
    expect(isChatMessage({ ...message, subagentTraces: loaded })).toBe(true);
  });

  test('the strip setting applies to step text; nothing gains a flat content field', () => {
    const kept = sanitizeChatMessage(message, { stripTokens: false }).subagentTraces[0];
    expect(kept.steps[0].text).toBe('plan<|endoftext|>');
    expect(kept).not.toHaveProperty('content');
  });

  test('the sanitiser drops a step of an unknown kind and keeps the trace', () => {
    const odd = {
      agentId: 'a',
      steps: [
        { kind: 'hologram', turn: 1 },
        { kind: 'text', turn: 1, text: 'x' },
      ],
    };
    expect(sanitizeChatMessage({ ...message, subagentTraces: [odd] }).subagentTraces).toStrictEqual(
      [{ agentId: 'a', steps: [{ kind: 'text', turn: 1, text: 'x' }] }]
    );
  });

  test('a legacy trace keeps its flat text and gets no steps', () => {
    const legacy = { agentId: 'a', content: 'old<|endoftext|> text' };
    expect(
      sanitizeChatMessage({ ...message, subagentTraces: [legacy] }).subagentTraces
    ).toStrictEqual([{ agentId: 'a', content: 'old text' }]);
  });

  test.each([
    ['steps that are not a list', { agentId: 'a', steps: 'x' }],
    ['content that is not text', { agentId: 'a', content: 5 }],
    ['neither steps nor content', { agentId: 'a' }],
  ])('the request check refuses a trace with %s', (_label, bad) => {
    expect(isChatMessage({ ...message, subagentTraces: [bad] })).toBe(false);
  });
});

describe('SubagentTraceBook builds the same steps the page does', () => {
  test('lines and chunks become steps; take() returns steps and no flat text', () => {
    const book = new SubagentTraceBook();
    expect(book.appendLine('call', 'a', 'starting', 1)).toBe(1);
    expect(book.appendChunk('call', 'a', 'thinking', 'hm', 1)).toBe(1);
    expect(book.appendChunk('call', 'a', 'content', 'done', 1)).toBe(1);
    expect(book.take('call')).toStrictEqual([
      {
        agentId: 'a',
        steps: [
          { kind: 'notice', turn: 1, text: 'starting', tone: 'info' },
          { kind: 'thinking', turn: 1, text: 'hm' },
          { kind: 'text', turn: 1, text: 'done' },
        ],
      },
    ]);
    expect(book.take('call')).toStrictEqual([]);
  });

  test('a write with no turn is filed under the agent’s latest turn, and says so', () => {
    const book = new SubagentTraceBook();
    book.appendChunk('call', 'a', 'content', 'x', 4);
    expect(book.appendLine('call', 'a', 'batch note')).toBe(4);
    expect(book.latestTurn('call', 'a')).toBe(4);
  });

  test('dropTurn reports whether anything went, and removes an agent left with nothing', () => {
    const book = new SubagentTraceBook();
    book.appendChunk('call', 'a', 'content', 'failed', 1);
    expect(book.dropTurn('call', 'a', 2)).toBe(false);
    expect(book.dropTurn('call', 'a', 1)).toBe(true);
    expect(book.dropTurn('call', 'missing', 1)).toBe(false);
    expect(book.take('call')).toStrictEqual([]);
  });

  test('the same writes give the page’s trace and the saved trace the same steps', () => {
    const events = [
      line('⚡ compacting', 1),
      chunk('thinking', 'a', 1),
      chunk('content', 'b', 1),
      { kind: 'dropTurn', turn: 1 },
      line('↻ retry', 1),
      chunk('content', 'c', 2),
    ];
    const book = new SubagentTraceBook();
    for (const event of events) {
      if (event.kind === 'line') book.appendLine('call', 'a', event.text, event.turn);
      if (event.kind === 'chunk') book.appendChunk('call', 'a', event.type, event.text, event.turn);
      if (event.kind === 'dropTurn') book.dropTurn('call', 'a', event.turn);
    }
    expect(book.take('call')[0].steps).toStrictEqual(apply(events));
  });
});
