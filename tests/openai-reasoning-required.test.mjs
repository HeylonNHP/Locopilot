/**
 * A provider that REQUIRES reasoning answers 400 "Reasoning is mandatory for
 * this endpoint and cannot be disabled" to `reasoning.effort: 'none'`. Locopilot
 * sends that for every call whose level is `off` (the compaction default), so
 * auto-compaction failed and a sub-agent over its window was stopped. The
 * adapter re-issues the request once at the lowest real effort and remembers.
 */

import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

import { openaiCompatibleAdapter } from '../src/services/adapters/openaiCompatibleAdapter.ts';
import {
  clearReasoningRequiredCache,
  isReasoningMandatoryMessage,
} from '../src/services/reasoningRequiredCache.ts';

const MODEL = 'reasoning-only';
const DUMP_DIR = path.join(process.cwd(), 'logs', 'debug-dumps');
const MESSAGE = 'Reasoning is mandatory for this endpoint and cannot be disabled';
const bodies = [];
let server;
let baseUrl;
let dumpsBefore = new Set();

const OK_RESPONSE = {
  id: 'resp_1',
  object: 'response',
  created_at: 1,
  status: 'completed',
  model: MODEL,
  output: [
    {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'ok', annotations: [] }],
    },
  ],
  usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
};

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      bodies.push(body);
      res.setHeader('content-type', 'application/json');
      if (body.reasoning?.effort === 'none' || body.reasoning === undefined) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: { message: MESSAGE, type: 'invalid_request_error' } }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify(OK_RESPONSE));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  if (existsSync(DUMP_DIR)) dumpsBefore = new Set(readdirSync(DUMP_DIR));
});

afterEach(() => {
  bodies.length = 0;
  clearReasoningRequiredCache();
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (existsSync(DUMP_DIR)) {
    for (const name of readdirSync(DUMP_DIR)) {
      if (!dumpsBefore.has(name)) rmSync(path.join(DUMP_DIR, name), { force: true });
    }
  }
});

const ctx = () => ({ baseUrl, provider: 'openai-compatible', requestId: 'reasoning-required' });
const params = (reasoningEffort) => ({
  model: MODEL,
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
  numCtx: 8192,
  reasoningEffort,
});

async function quietly(fn) {
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    return await fn();
  } finally {
    quiet.mockRestore();
  }
}

describe('isReasoningMandatoryMessage', () => {
  test.each([
    ['400 Reasoning is mandatory for this endpoint and cannot be disabled', true],
    ['reasoning is required', true],
    ['Reasoning cannot be disabled for this model', true],
    ['The upstream provider rejected the request as invalid.', false],
    ['temperature is not supported', false],
  ])('%s', (message, expected) => {
    expect(isReasoningMandatoryMessage(message)).toBe(expected);
  });
});

describe('a model that requires reasoning', () => {
  test('an `off` request is re-issued once at effort low and that answer is returned', async () => {
    const response = await quietly(() => openaiCompatibleAdapter.sendChat(ctx(), params('off')));
    expect(response.message.content).toBe('ok');
    expect(bodies).toHaveLength(2);
    expect(bodies[0].reasoning.effort).toBe('none');
    expect(bodies[1].reasoning.effort).toBe('low');
  });

  test('the next call goes straight to effort low', async () => {
    await quietly(() => openaiCompatibleAdapter.sendChat(ctx(), params('off')));
    bodies.length = 0;
    await quietly(() => openaiCompatibleAdapter.sendChat(ctx(), params('off')));
    expect(bodies).toHaveLength(1);
    expect(bodies[0].reasoning.effort).toBe('low');
  });

  test('a request that already asks for reasoning is not touched', async () => {
    await quietly(() => openaiCompatibleAdapter.sendChat(ctx(), params('high')));
    expect(bodies).toHaveLength(1);
    expect(bodies[0].reasoning.effort).toBe('high');
  });

  test('the streaming path re-issues too', async () => {
    await quietly(async () => {
      try {
        for await (const _chunk of openaiCompatibleAdapter.sendChatStream(ctx(), params('off'))) {
          // drain
        }
      } catch {
        // the fake provider does not speak SSE
      }
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[1].reasoning.effort).toBe('low');
    expect(bodies[1].stream).toBe(true);
  });
});
