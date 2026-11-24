/**
 * Tests for how the openai-compatible adapter reports things.
 *
 * WHY these tests exist: the adapter had two `console.warn` calls on hot
 * paths. One printed the whole reasoning payload on EVERY reasoning-bearing
 * request, so a conversation with reasoning enabled wrote to the console on
 * every single turn. The other fired for any reasoning event the adapter
 * does not handle — which a provider does on every turn, so it was just as
 * noisy. Everything else in the file routes through `debugLog`.
 *
 * The one `console.warn` that remains is the one-time deprecation notice
 * for `setApiKey`/`clearApiKey`, which is guarded by a flag and fires at
 * most once in the process's lifetime.
 */

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { readFileSync } from 'node:fs';

import { debugLog } from '../src/app/lib/debugLogger.ts';
import { buildResponseParams } from '../src/services/adapters/openaiCompatibleAdapter.ts';

const ADAPTER = 'src/services/adapters/openaiCompatibleAdapter.ts';

/** A minimal set of chat params. */
function params(overrides = {}) {
  return {
    model: 'test-model',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    numCtx: 8192,
    ...overrides,
  };
}

describe('the adapter does not write to the console', () => {
  let warn;
  let debug;

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    debug = jest.spyOn(debugLog, 'debug').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('building a request with reasoning does not print to the console', () => {
    buildResponseParams(params({ reasoningEffort: 'medium' }), false, { requestId: 'req-1' });

    expect(warn).not.toHaveBeenCalled();
  });

  test('the reasoning payload is reported through debugLog instead', () => {
    buildResponseParams(params({ reasoningEffort: 'medium' }), false, { requestId: 'req-1' });

    expect(debug).toHaveBeenCalledWith(
      'openai_adapter_reasoning',
      expect.objectContaining({
        layer: 'adapter',
        requestId: 'req-1',
        model: 'test-model',
        effort: 'medium',
      })
    );
  });

  test('a request without reasoning says nothing at all', () => {
    buildResponseParams(params(), false, { requestId: 'req-1' });

    expect(warn).not.toHaveBeenCalled();
    expect(debug).not.toHaveBeenCalledWith('openai_adapter_reasoning', expect.anything());
  });

  test('the only console.warn left is the one-time deprecation notice', () => {
    const source = readFileSync(ADAPTER, 'utf8');
    const calls = source.match(/console\.warn\(/g) ?? [];

    // Exactly one: the `setApiKey`/`clearApiKey` deprecation shim, which
    // is guarded by a flag and prints at most once per process.
    expect(calls).toHaveLength(1);
    expect(source).toContain('legacyClientWarning');
  });
});
