/**
 * A provider that rejects a sampling parameter WITHOUT naming it.
 *
 * Airia's `gpt-6-luna` answers a request with `temperature: 0` with the generic
 * "The upstream provider rejected the request as invalid." and answers the same
 * request without it normally (checked live, 2026-12-04; CONFIRMATIONS C-046).
 * Every compaction call sends `temperature: 0`, so every compaction failed, and
 * the reactive cache could not learn anything because the message names no
 * parameter. The adapter now re-issues such a request once without its sampling
 * parameters and, when that works, remembers the parameter as unsupported.
 *
 * The fake provider is a plain `http.createServer` on 127.0.0.1: no network
 * egress, no key.
 */

import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

import { openaiCompatibleAdapter } from '../src/services/adapters/openaiCompatibleAdapter.ts';
import {
  clearSamplingParamCache,
  peekSamplingParamSupportMap,
} from '../src/services/samplingParamsCache.ts';

const MODEL = 'picky-model';
const DUMP_DIR = path.join(process.cwd(), 'logs', 'debug-dumps');

/** How the fake provider answers a request that carries `temperature`. */
let rejectionMessage = 'The upstream provider rejected the request as invalid.';
/** Reject every request, whatever it carries. */
let rejectEverything = false;
/** The JSON bodies the fake provider received, in order. */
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
      if (rejectEverything || body.temperature !== undefined) {
        res.writeHead(400);
        res.end(
          JSON.stringify({
            error: {
              code: null,
              message: rejectionMessage,
              param: null,
              type: 'invalid_request_error',
            },
          })
        );
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify(OK_RESPONSE));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  if (existsSync(DUMP_DIR)) {
    dumpsBefore = new Set(readdirSync(DUMP_DIR));
  }
});

afterEach(() => {
  bodies.length = 0;
  rejectEverything = false;
  rejectionMessage = 'The upstream provider rejected the request as invalid.';
  clearSamplingParamCache();
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (existsSync(DUMP_DIR)) {
    for (const name of readdirSync(DUMP_DIR)) {
      if (!dumpsBefore.has(name)) {
        rmSync(path.join(DUMP_DIR, name), { force: true });
      }
    }
  }
});

const ctx = () => ({ baseUrl, provider: 'openai-compatible', requestId: 'sampling-retry' });

function params(options) {
  return {
    model: MODEL,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    numCtx: 8192,
    ...(options ? { options } : {}),
  };
}

async function quietly(fn) {
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    return await fn();
  } finally {
    quiet.mockRestore();
  }
}

describe('a 400 that does not name the sampling parameter', () => {
  test('the request is re-issued once without the parameter, and that answer is returned', async () => {
    const response = await quietly(() =>
      openaiCompatibleAdapter.sendChat(ctx(), params({ temperature: 0 }))
    );
    expect(response.message.content).toBe('ok');
    expect(bodies).toHaveLength(2);
    expect(bodies[0].temperature).toBe(0);
    expect(bodies[1]).not.toHaveProperty('temperature');
  });

  test('the parameter is then remembered, so the next call does not send it at all', async () => {
    await quietly(() => openaiCompatibleAdapter.sendChat(ctx(), params({ temperature: 0 })));
    bodies.length = 0;
    await quietly(() => openaiCompatibleAdapter.sendChat(ctx(), params({ temperature: 0 })));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty('temperature');
    const map = peekSamplingParamSupportMap(baseUrl, 'openai-compatible', MODEL);
    expect(map.temperature?.state).toBe('unsupported');
  });

  test('the streaming path does the same', async () => {
    const stream = openaiCompatibleAdapter.sendChatStream(ctx(), params({ temperature: 0 }));
    // The fake provider answers with plain JSON, which the stream reader
    // rejects; what matters here is that the request was re-issued.
    await quietly(async () => {
      try {
        for await (const _chunk of stream) {
          // drain
        }
      } catch {
        // expected: the fake provider does not speak SSE
      }
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[0].temperature).toBe(0);
    expect(bodies[1]).not.toHaveProperty('temperature');
    expect(bodies[1].stream).toBe(true);
  });

  test('a message that names the parameter is also answered, not only learned from', async () => {
    rejectionMessage = "Unsupported parameter: 'temperature' is not supported with this model.";
    const response = await quietly(() =>
      openaiCompatibleAdapter.sendChat(ctx(), params({ temperature: 0 }))
    );
    expect(response.message.content).toBe('ok');
    expect(bodies).toHaveLength(2);
  });
});

describe('when the retry does not apply or does not help', () => {
  test('a request with no sampling parameter is not re-issued', async () => {
    rejectEverything = true;
    await quietly(async () => {
      await expect(openaiCompatibleAdapter.sendChat(ctx(), params())).rejects.toThrow();
    });
    expect(bodies).toHaveLength(1);
  });

  test('a context-limit 400 is not re-issued (the request would be sent twice for nothing)', async () => {
    rejectionMessage = "This model's maximum context length is 1000 tokens, you sent 2000.";
    await quietly(async () => {
      await expect(
        openaiCompatibleAdapter.sendChat(ctx(), params({ temperature: 0 }))
      ).rejects.toThrow();
    });
    expect(bodies).toHaveLength(1);
  });

  test('when the retry fails too, the ORIGINAL error is thrown and nothing is remembered', async () => {
    rejectEverything = true;
    await quietly(async () => {
      await expect(
        openaiCompatibleAdapter.sendChat(ctx(), params({ temperature: 0 }))
      ).rejects.toThrow(/rejected the request as invalid/);
    });
    expect(bodies).toHaveLength(2);
    const map = peekSamplingParamSupportMap(baseUrl, 'openai-compatible', MODEL);
    expect(map.temperature?.state).not.toBe('unsupported');
  });

  test('with two sampling parameters sent, the retry helps but nothing is remembered', async () => {
    const response = await quietly(() =>
      openaiCompatibleAdapter.sendChat(ctx(), params({ temperature: 0, top_p: 0.9 }))
    );
    expect(response.message.content).toBe('ok');
    expect(bodies[1]).not.toHaveProperty('top_p');
    const map = peekSamplingParamSupportMap(baseUrl, 'openai-compatible', MODEL);
    expect(map.temperature?.state).not.toBe('unsupported');
    expect(map.top_p?.state).not.toBe('unsupported');
  });
});
