/**
 * Unit tests for the reasoning text extracted from a Responses reasoning item.
 *
 * WHY these tests exist: a reasoning item carries the reasoning in up to
 * three places — `summary[]` (a model-authored digest), `content[]` (the
 * raw reasoning text) and `encrypted_content` (not text at all). The
 * non-streaming path read the summary and nothing else, so a provider that
 * returns only the raw reasoning lost it entirely: the model reasoned, the
 * tokens were billed, and the UI showed nothing.
 *
 * The STREAMING path has always handled the raw case, via
 * `response.reasoning_text.delta`, so the two paths disagreed about the
 * same provider's response.
 */

import { describe, expect, test } from '@jest/globals';

import { extractReasoningText } from '../src/services/adapters/openaiCompatibleAdapter.ts';

describe('extractReasoningText', () => {
  test('reads the summary when there is one', () => {
    const text = extractReasoningText({
      type: 'reasoning',
      id: 'rs_1',
      summary: [{ type: 'summary_text', text: 'Weighing the options.' }],
    });
    expect(text).toBe('Weighing the options.');
  });

  test('joins several summary parts', () => {
    const text = extractReasoningText({
      type: 'reasoning',
      id: 'rs_1',
      summary: [
        { type: 'summary_text', text: 'First, ' },
        { type: 'summary_text', text: 'then.' },
      ],
    });
    expect(text).toBe('First, then.');
  });

  test('falls back to the raw content when there is no summary', () => {
    const text = extractReasoningText({
      type: 'reasoning',
      id: 'rs_1',
      summary: [],
      content: [{ type: 'reasoning_text', text: 'The raw reasoning.' }],
    });
    expect(text).toBe('The raw reasoning.');
  });

  test('falls back to the raw content when the summary is empty of text', () => {
    const text = extractReasoningText({
      type: 'reasoning',
      id: 'rs_1',
      summary: [{ type: 'summary_text', text: '' }],
      content: [{ type: 'reasoning_text', text: 'The raw reasoning.' }],
    });
    expect(text).toBe('The raw reasoning.');
  });

  test('joins several raw content parts', () => {
    const text = extractReasoningText({
      type: 'reasoning',
      id: 'rs_1',
      summary: [],
      content: [
        { type: 'reasoning_text', text: 'One. ' },
        { type: 'reasoning_text', text: 'Two.' },
      ],
    });
    expect(text).toBe('One. Two.');
  });

  test('prefers the summary over the raw content', () => {
    const text = extractReasoningText({
      type: 'reasoning',
      id: 'rs_1',
      summary: [{ type: 'summary_text', text: 'The digest.' }],
      content: [{ type: 'reasoning_text', text: 'The raw reasoning.' }],
    });
    expect(text).toBe('The digest.');
  });

  test('an item with neither yields nothing', () => {
    expect(extractReasoningText({ type: 'reasoning', id: 'rs_1', summary: [] })).toBe('');
  });

  test('an item with no summary array yields nothing', () => {
    expect(extractReasoningText({ type: 'reasoning', id: 'rs_1' })).toBe('');
  });
});
