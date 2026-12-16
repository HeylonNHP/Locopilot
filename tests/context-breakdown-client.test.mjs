import { describe, expect, test } from '@jest/globals';

import {
  contextBreakdownRequestUrl,
  fetchContextBreakdown,
  parseContextBreakdownBody,
} from '@/app/lib/contextBreakdownClient';
import { buildContextBreakdown } from '@/services/contextBreakdown';

const validBreakdown = buildContextBreakdown({
  parts: { messages: 100, systemPrompt: 50, skills: 10, systemTools: 20, mcpTools: 5 },
  usedTokens: 0,
  limitTokens: 32_768,
});

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => body,
  };
}

describe('contextBreakdownRequestUrl', () => {
  test('builds the path with no query when nothing is set', () => {
    expect(contextBreakdownRequestUrl({})).toBe('/api/context-breakdown');
    expect(contextBreakdownRequestUrl({ sessionId: null, model: null, providerId: null })).toBe(
      '/api/context-breakdown'
    );
  });

  test('includes a positive session id and omits the placeholder / invalid ids', () => {
    expect(contextBreakdownRequestUrl({ sessionId: 42 })).toBe(
      '/api/context-breakdown?sessionId=42'
    );
    // A fresh chat has no session yet; the store's stream key placeholder is
    // -1, and neither may be sent as a session id.
    expect(contextBreakdownRequestUrl({ sessionId: -1 })).toBe('/api/context-breakdown');
    expect(contextBreakdownRequestUrl({ sessionId: 0 })).toBe('/api/context-breakdown');
    expect(contextBreakdownRequestUrl({ sessionId: 1.5 })).toBe('/api/context-breakdown');
  });

  test('encodes the model and provider id and trims blanks', () => {
    expect(
      contextBreakdownRequestUrl({
        sessionId: 7,
        model: 'qwen3:0.6b',
        providerId: 'ollama-cloud',
      })
    ).toBe('/api/context-breakdown?sessionId=7&model=qwen3%3A0.6b&providerId=ollama-cloud');
    expect(contextBreakdownRequestUrl({ model: '   ', providerId: ' ' })).toBe(
      '/api/context-breakdown'
    );
  });
});

describe('parseContextBreakdownBody', () => {
  test('extracts a valid snapshot from the response envelope', () => {
    const body = { breakdown: validBreakdown, model: 'm', providerId: 'p' };
    expect(parseContextBreakdownBody(body)).toEqual(validBreakdown);
  });

  test.each([
    ['null body', null],
    ['a string body', 'nope'],
    ['a missing breakdown', {}],
    ['a malformed breakdown', { breakdown: { usedTokens: 1 } }],
    ['an error envelope', { error: 'No model is selected.' }],
  ])('%s reads as null', (_label, body) => {
    expect(parseContextBreakdownBody(body)).toBeNull();
  });
});

describe('fetchContextBreakdown', () => {
  test('requests the URL with no-store and returns the parsed snapshot', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ breakdown: validBreakdown, model: 'm', providerId: 'p' });
    };
    const result = await fetchContextBreakdown(
      { sessionId: 5, model: 'm', providerId: 'p' },
      { fetchImpl }
    );

    expect(result).toEqual(validBreakdown);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/context-breakdown?sessionId=5&model=m&providerId=p');
    expect(calls[0].init).toMatchObject({ method: 'GET', cache: 'no-store' });
  });

  test('passes the abort signal through when one is given', async () => {
    const controller = new AbortController();
    let seen;
    const fetchImpl = async (_url, init) => {
      seen = init.signal;
      return jsonResponse({ breakdown: validBreakdown });
    };
    await fetchContextBreakdown({}, { fetchImpl, signal: controller.signal });
    expect(seen).toBe(controller.signal);
  });

  test('a non-OK response reads as null', async () => {
    const fetchImpl = async () =>
      jsonResponse({ error: 'No model is selected.' }, { ok: false, status: 400 });
    expect(await fetchContextBreakdown({}, { fetchImpl })).toBeNull();
  });

  test('a rejected request reads as null instead of throwing', async () => {
    const fetchImpl = async () => {
      throw new Error('network down');
    };
    expect(await fetchContextBreakdown({}, { fetchImpl })).toBeNull();
  });

  test('a malformed JSON body reads as null', async () => {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('invalid json');
      },
    });
    expect(await fetchContextBreakdown({}, { fetchImpl })).toBeNull();
  });
});
