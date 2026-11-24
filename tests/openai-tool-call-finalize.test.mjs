/**
 * Unit tests for the streaming tool-call finalizer in the openai-compatible
 * adapter.
 *
 * WHY these tests exist: a tool-call fragment that arrives without a call id
 * or without a name cannot be turned into a tool call, so it has to be
 * dropped — and it used to be dropped SILENTLY. The model had asked for a
 * tool, the adapter discarded the request, and the turn carried on as if it
 * had not. Nothing was logged.
 *
 * That path is not rare. The SDK's `ResponseFunctionCallArgumentsDeltaEvent`
 * carries only `delta`, `item_id` and `output_index` — no `call_id`, no
 * `name` — so on a spec-compliant server the identity arrives only via
 * `response.output_item.done`. A provider that streams the argument deltas
 * but not that event loses every tool call it makes, invisibly.
 *
 * These tests pin both halves: the complete fragment still becomes a tool
 * call, and the incomplete one is recorded as a `tool_call_dropped`
 * diagnostic that says what was missing.
 */

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { debugLog } from '../src/app/lib/debugLogger.ts';
import { finalizeToolCalls } from '../src/services/adapters/openaiCompatibleAdapter.ts';

/** A fragment the provider identified completely. */
const complete = { call_id: 'call_1', name: 'run_command', arguments: '{"cmd":"ls"}' };

describe('finalizeToolCalls', () => {
  /** Capture diagnostics instead of writing the log file. */
  let diagnostic;
  const logged = () => diagnostic.mock.calls.map(([entry]) => entry);
  const drops = () => logged().filter((entry) => entry.phase === 'tool_call_dropped');

  beforeEach(() => {
    diagnostic = jest.spyOn(debugLog, 'diagnostic').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('a complete fragment becomes a tool call', () => {
    const calls = finalizeToolCalls(new Map([[0, { ...complete }]]));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toStrictEqual({
      id: 'call_1',
      function: { name: 'run_command', arguments: { cmd: 'ls' } },
    });
    expect(drops()).toHaveLength(0);
  });

  test('a fragment with no call id is dropped, and the drop is recorded', () => {
    const calls = finalizeToolCalls(
      new Map([[0, { name: 'run_command', arguments: '{"cmd":"ls"}' }]])
    );
    expect(calls).toBeUndefined();
    expect(drops()).toHaveLength(1);
    expect(drops()[0]).toMatchObject({
      phase: 'tool_call_dropped',
      outputIndex: 0,
      missingCallId: true,
      missingName: false,
      result: 'discarded',
    });
  });

  test('a fragment with no name is dropped, and the drop is recorded', () => {
    const calls = finalizeToolCalls(new Map([[0, { call_id: 'call_1', arguments: '{}' }]]));
    expect(calls).toBeUndefined();
    expect(drops()).toHaveLength(1);
    expect(drops()[0]).toMatchObject({
      phase: 'tool_call_dropped',
      missingCallId: false,
      missingName: true,
      result: 'discarded',
    });
  });

  test('a fragment with neither is dropped, and the drop is recorded', () => {
    const calls = finalizeToolCalls(new Map([[3, { arguments: '{"cmd":"ls"}' }]]));
    expect(calls).toBeUndefined();
    expect(drops()).toHaveLength(1);
    expect(drops()[0]).toMatchObject({
      phase: 'tool_call_dropped',
      outputIndex: 3,
      missingCallId: true,
      missingName: true,
      receivedArgumentChars: 12,
    });
  });

  test('one bad fragment does not discard the good ones beside it', () => {
    const calls = finalizeToolCalls(
      new Map([
        [0, { name: 'run_command', arguments: '{}' }],
        [1, { ...complete }],
      ])
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].id).toBe('call_1');
    expect(drops()).toHaveLength(1);
    expect(drops()[0]).toMatchObject({ outputIndex: 0 });
  });

  test('the diagnostic carries the request context it was given', () => {
    finalizeToolCalls(new Map([[0, { arguments: '' }]]), {
      requestId: 'req-1',
      model: 'test-model',
      provider: 'openai-compatible',
    });
    expect(drops()[0]).toMatchObject({
      requestId: 'req-1',
      model: 'test-model',
      provider: 'openai-compatible',
    });
  });

  test('an empty accumulator produces no calls and no diagnostics', () => {
    expect(finalizeToolCalls(new Map())).toBeUndefined();
    expect(logged()).toHaveLength(0);
  });
});
