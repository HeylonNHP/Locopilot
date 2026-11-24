/**
 * Unit tests for the sampling parameters the RESPONSES path sends.
 *
 * The Responses API defines `temperature` and `top_p` and NOT `seed`,
 * `stop`, `frequency_penalty`, `presence_penalty` or `logit_bias`
 * (`ResponseCreateParamsBase` in the installed `openai` 6.49.0). The
 * adapter used to write all seven onto the payload, hidden by an
 * `as Record<string, unknown>` cast, so the type checker could not see
 * it and the per-parameter support cache could only learn to drop them
 * reactively — after a provider had already answered 400.
 *
 * These tests pin the split: the Responses path sends only what the
 * endpoint defines, and the per-parameter support cache still applies
 * on top of that.
 *
 * Mirrors the `tests/sampling-params-cache.test.mjs` style: direct
 * imports of the exported helpers, one assertion per case.
 */

import { describe, expect, test } from '@jest/globals';

import {
  applySupportedSamplingParams,
  RESPONSES_SAMPLING_PARAMS,
} from '../src/services/adapters/openaiCompatibleAdapter.ts';

/** The names the Responses API does not define. */
const UNSUPPORTED_BY_RESPONSES = ['seed', 'stop', 'frequency_penalty', 'presence_penalty'];

describe('the Responses sampling-parameter allowlist', () => {
  test('contains exactly the parameters the Responses API defines', () => {
    expect([...RESPONSES_SAMPLING_PARAMS].sort()).toStrictEqual(['temperature', 'top_p']);
  });

  test('excludes every parameter the Responses API does not define', () => {
    for (const name of UNSUPPORTED_BY_RESPONSES) {
      expect(RESPONSES_SAMPLING_PARAMS).not.toContain(name);
    }
  });
});

describe('applySupportedSamplingParams on the Responses path', () => {
  /** Build a payload and materialize the given options onto it. */
  function materialize(options, supportMap) {
    const payload = {};
    applySupportedSamplingParams(payload, options, supportMap, RESPONSES_SAMPLING_PARAMS);
    return payload;
  }

  test('writes temperature and top_p', () => {
    const payload = materialize({ temperature: 0.4, top_p: 0.9 });
    expect(payload).toStrictEqual({ temperature: 0.4, top_p: 0.9 });
  });

  test('does not write the parameters the Responses API does not define', () => {
    const payload = materialize({
      temperature: 0.4,
      top_p: 0.9,
      seed: 42,
      stop: ['\n\n'],
      frequency_penalty: 0.2,
      presence_penalty: 0.1,
    });
    expect(payload).toStrictEqual({ temperature: 0.4, top_p: 0.9 });
    for (const name of UNSUPPORTED_BY_RESPONSES) {
      expect(payload).not.toHaveProperty(name);
    }
  });

  test('writes nothing when no options are supplied', () => {
    expect(materialize(undefined)).toStrictEqual({});
  });

  test('writes nothing when every option is undefined', () => {
    expect(materialize({ temperature: undefined, top_p: undefined })).toStrictEqual({});
  });

  test('still honours an "unsupported" verdict from the support cache', () => {
    const payload = materialize(
      { temperature: 0.4, top_p: 0.9 },
      { temperature: { state: 'unsupported', source: 'cache' } }
    );
    expect(payload).toStrictEqual({ top_p: 0.9 });
  });

  test('keeps a parameter the support cache marked supported', () => {
    const payload = materialize(
      { temperature: 0.4, top_p: 0.9 },
      { temperature: { state: 'supported', source: 'probe' } }
    );
    expect(payload).toStrictEqual({ temperature: 0.4, top_p: 0.9 });
  });

  test('a verdict about another parameter does not affect this one', () => {
    const payload = materialize(
      { temperature: 0.4, top_p: 0.9 },
      { top_p: { state: 'unsupported', source: 'cache' } }
    );
    expect(payload).toStrictEqual({ temperature: 0.4 });
  });
});
