/** The "resumable" badge's data survives saving and is validated on the way in. */

import { describe, expect, test } from '@jest/globals';

const { normaliseSavedRun, normaliseSubagentTrace } =
  await import('../src/services/subagentSteps.ts');
const { sanitizeChatMessage } = await import('../src/services/textUtils.ts');

describe('normaliseSavedRun', () => {
  test('accepts a handle with a stopped or failed status', () => {
    expect(normaliseSavedRun({ handle: 'sa_abc', status: 'stopped' })).toEqual({
      handle: 'sa_abc',
      status: 'stopped',
    });
    expect(normaliseSavedRun({ handle: 'sa_abc', status: 'failed' })?.status).toBe('failed');
  });

  test.each([
    ['no object', null],
    ['an empty handle', { handle: '', status: 'stopped' }],
    ['a too-long handle', { handle: 'x'.repeat(65), status: 'stopped' }],
    ['a completed run', { handle: 'sa_abc', status: 'completed' }],
    ['a non-string handle', { handle: 7, status: 'failed' }],
  ])('rejects %s', (_name, value) => {
    expect(normaliseSavedRun(value)).toBeUndefined();
  });
});

describe('a trace keeps its saved run through saving and loading', () => {
  const trace = {
    agentId: 'a',
    steps: [],
    savedRun: { handle: 'sa_abc', status: 'stopped', extra: 'dropped' },
  };

  test('the request-body validator', () => {
    expect(normaliseSubagentTrace(trace)?.savedRun).toEqual({
      handle: 'sa_abc',
      status: 'stopped',
    });
  });

  test('the message sanitiser', () => {
    const message = sanitizeChatMessage({ role: 'tool', content: 'x', subagentTraces: [trace] });
    expect(message.subagentTraces?.[0]?.savedRun).toEqual({ handle: 'sa_abc', status: 'stopped' });
  });
});
