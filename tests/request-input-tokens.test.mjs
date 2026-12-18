import { afterEach, describe, expect, test } from '@jest/globals';

import {
  countInFlightBatchTokens,
  countRequestInputTokens,
  createToolSchemaTokenCounter,
} from '../src/services/requestInputTokens.ts';
import { resetTokenCalibration, setTokenCalibration } from '../src/services/tokenCalibration.ts';
import * as tokenizer from '../src/services/tokenizer.ts';

const MODEL = 'test-model';
const messages = [
  { role: 'system', content: 'You are helpful.' },
  { role: 'user', content: 'Hello there, please read a page.' },
];
const bigTools = Array.from({ length: 40 }, (_, i) => ({
  type: 'function',
  function: {
    name: `tool_${i}`,
    description: 'Does a thing with many words in its description. '.repeat(10),
    parameters: { type: 'object', properties: { a: { type: 'string' } } },
  },
}));

afterEach(() => resetTokenCalibration());

describe('countRequestInputTokens', () => {
  test('empty or missing tools add the empty-list schema only', () => {
    const empty = createToolSchemaTokenCounter([])(MODEL);
    expect(empty).toBe(tokenizer.countCalibratedTextTokens('[]', MODEL));
    expect(createToolSchemaTokenCounter(undefined)(MODEL)).toBe(empty);
    expect(countRequestInputTokens(messages, MODEL, createToolSchemaTokenCounter([]))).toBe(
      tokenizer.countMessagesTokens(messages, MODEL) + empty
    );
  });

  test('a large tool list adds exactly the calibrated schema tokens', () => {
    const counter = createToolSchemaTokenCounter(bigTools);
    const schema = counter(MODEL);
    expect(schema).toBe(tokenizer.countCalibratedTextTokens(JSON.stringify(bigTools), MODEL));
    expect(schema).toBeGreaterThan(1000);
    expect(countRequestInputTokens(messages, MODEL, counter)).toBe(
      tokenizer.countMessagesTokens(messages, MODEL) + schema
    );
  });

  test('the schema is tokenised once across calls', () => {
    const counter = createToolSchemaTokenCounter(bigTools);
    const first = counter(MODEL);
    // Same raw count reused: results identical without re-encoding.
    expect(counter(MODEL)).toBe(first);
    expect(counter(MODEL)).toBe(first);
  });

  test('a calibration change is followed, and a model change recomputes', () => {
    const counter = createToolSchemaTokenCounter(bigTools);
    const before = counter(MODEL);
    setTokenCalibration(MODEL, { factor: 1.5, samples: 1, updatedAt: 1 });
    const after = counter(MODEL);
    expect(after).toBe(tokenizer.countCalibratedTextTokens(JSON.stringify(bigTools), MODEL));
    expect(after).toBeGreaterThan(before);
    expect(counter('other-model')).toBe(
      tokenizer.countCalibratedTextTokens(JSON.stringify(bigTools), 'other-model')
    );
  });
});

describe('countInFlightBatchTokens', () => {
  const assistant = { role: 'assistant', content: 'calling', tool_calls: [] };
  const results = [{ role: 'tool', content: 'result text '.repeat(50), tool_call_id: 'a' }];

  test('equals the messages counted together', () => {
    expect(countInFlightBatchTokens(MODEL, assistant, results)).toBe(
      tokenizer.countMessagesTokens([assistant, ...results], MODEL)
    );
  });

  test('is 0 for nothing in flight, and works without an assistant', () => {
    expect(countInFlightBatchTokens(MODEL, undefined, [])).toBe(0);
    expect(countInFlightBatchTokens(MODEL, undefined, results)).toBe(
      tokenizer.countMessagesTokens(results, MODEL)
    );
  });
});
