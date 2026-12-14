/**
 * What a chat request sends (src/app/lib/requestMessages.ts): the
 * conversation without sub-agent traces, which the server already has saved.
 */
import { describe, expect, test } from '@jest/globals';

import { withoutSubagentTraces } from '../src/app/lib/requestMessages.ts';

describe('withoutSubagentTraces', () => {
  const traced = {
    role: 'tool',
    content: 'done',
    tool_call_id: 'call-1',
    subagentTraces: [{ agentId: 'a', steps: [{ kind: 'text', turn: 1, text: 'x' }] }],
  };
  const plain = { role: 'user', content: 'hi' };

  test('drops the traces and keeps every other field', () => {
    expect(withoutSubagentTraces([traced])).toStrictEqual([
      { role: 'tool', content: 'done', tool_call_id: 'call-1' },
    ]);
  });

  test('passes a message without traces through as the same object', () => {
    expect(withoutSubagentTraces([plain])[0]).toBe(plain);
  });

  test('never changes the conversation it was given', () => {
    withoutSubagentTraces([traced]);
    expect(traced.subagentTraces).toHaveLength(1);
  });
});
