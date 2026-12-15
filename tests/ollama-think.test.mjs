/**
 * The level reaches Ollama in the top-level `think` field, and a model that
 * cannot think is asked again without it. Driven against a fake Ollama.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import http from 'node:http';

import { buildLlmRequestContext, sendLlmChat } from '../src/services/llm.ts';
import { clearNonThinkingCache } from '../src/services/nonThinkingCache.ts';

let server;
let ctx;
let bodies;
let reply;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      const [status, payload] = reply(body);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ctx = buildLlmRequestContext({
    provider: 'ollama',
    baseUrl: `http://127.0.0.1:${server.address().port}`,
  });
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const ok = [200, { message: { role: 'assistant', content: 'hi' }, done: true }];
const cannotThink = [400, { error: '"m" does not support thinking' }];

beforeEach(() => {
  bodies = [];
  reply = () => ok;
  clearNonThinkingCache();
});

const send = (extra, stream = false) =>
  sendLlmChat(
    ctx,
    { model: 'm', messages: [{ role: 'user', content: 'q' }], tools: [], ...extra },
    stream ? () => {} : undefined
  );

describe('the think field', () => {
  test.each([
    ['none', false],
    ['minimal', 'minimal'],
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'xhigh'],
    ['max', 'max'],
  ])('level %s is sent as %s', async (reasoningEffort, expected) => {
    await send({ reasoningEffort, think: true });
    expect(bodies[0].think).toBe(expected);
    expect(bodies[0].options).not.toHaveProperty('think');
  });

  test.each([
    ['off, whatever the caller flag says', { reasoningEffort: 'off', think: true }, false],
    ['only the flag', { think: false }, false],
    ['neither', {}, undefined],
    ['model default sends no level', { reasoningEffort: 'default' }, undefined],
    [
      'model default leaves the caller flag alone',
      { reasoningEffort: 'default', think: false },
      false,
    ],
  ])('%s', async (_name, extra, expected) => {
    await send(extra);
    expect(bodies[0].think).toBe(expected);
  });
});

describe.each([
  ['non-streaming', false],
  ['streaming', true],
])('a model that cannot think (%s)', (_name, stream) => {
  beforeEach(() => {
    reply = (body) => (body.think ? cannotThink : ok);
  });

  test('is asked again without the field, and remembered', async () => {
    const response = await send({ reasoningEffort: 'high' }, stream);
    expect(response.message.content).toBe('hi');
    await send({ reasoningEffort: 'high' }, stream);
    expect(bodies.map((b) => b.think)).toEqual(['high', undefined, undefined]);
  });

  test('another 400 is thrown, not retried', async () => {
    reply = () => [400, { error: 'invalid think value: "xhigh"' }];
    await expect(send({ reasoningEffort: 'xhigh' }, stream)).rejects.toThrow('400');
    expect(bodies).toHaveLength(1);
  });
});
