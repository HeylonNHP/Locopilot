/**
 * A provider that REQUIRES reasoning answers 400 to `reasoning.effort: 'none'`.
 * Off is off (owner's decision): the request is not re-issued at another level,
 * and the provider's error reaches the caller.
 */

import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

import { openaiCompatibleAdapter } from '../src/services/adapters/openaiCompatibleAdapter.ts';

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

describe('a model that requires reasoning', () => {
  test('an `off` request fails with the provider message, sent once', async () => {
    await quietly(() =>
      expect(openaiCompatibleAdapter.sendChat(ctx(), params('off'))).rejects.toThrow(MESSAGE)
    );
    expect(bodies.map((body) => body.reasoning.effort)).toEqual(['none']);
  });

  test('`default` sends no reasoning field at all (so this model rejects it too)', async () => {
    await quietly(() =>
      expect(openaiCompatibleAdapter.sendChat(ctx(), params('default'))).rejects.toThrow(MESSAGE)
    );
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty('reasoning');
  });

  test('the streaming path fails the same way', async () => {
    const drain = async () => {
      for await (const _chunk of openaiCompatibleAdapter.sendChatStream(ctx(), params('off'))) {
        // drain
      }
    };
    await quietly(() => expect(drain()).rejects.toThrow(MESSAGE));
    expect(bodies).toHaveLength(1);
  });
});
