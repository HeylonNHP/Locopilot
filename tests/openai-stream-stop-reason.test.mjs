/**
 * The stream's final event sets the stop reason. A reply cut by the output
 * limit arrives as `response.incomplete` (seen live on OpenRouter,
 * CONFIRMATIONS C-074), which the adapter used to ignore: no stop reason and no
 * token counts. The fake provider is a local `http` server; no network.
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { createServer } from 'node:http';

import { openaiCompatibleAdapter } from '../src/services/adapters/openaiCompatibleAdapter.ts';

let server;
let baseUrl;
let ending;

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const response = {
        id: 'resp_1',
        created_at: 1,
        model: 'm',
        output: [],
        usage: { input_tokens: 5, output_tokens: 16, total_tokens: 21 },
        ...ending,
      };
      const events = [
        { type: 'response.output_text.delta', delta: 'partial' },
        { type: `response.${ending.status}`, response },
      ];
      for (const event of events) {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

describe('the streamed stop reason', () => {
  test.each([
    ['completed', undefined, 'stop'],
    ['incomplete', 'max_output_tokens', 'length'],
    ['incomplete', 'content_filter', 'content_filter'],
    ['failed', undefined, 'error'],
  ])('%s (%s) is reported as %s, with the token counts', async (status, reason, expected) => {
    ending = { status, ...(reason ? { incomplete_details: { reason } } : {}) };
    const chunks = [];
    const stream = openaiCompatibleAdapter.sendChatStream(
      { baseUrl, provider: 'openai-compatible' },
      { model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [], numCtx: 8192 }
    );
    for await (const chunk of stream) chunks.push(chunk);

    expect(chunks.at(-1)).toMatchObject({ done: true, done_reason: expected, eval_count: 16 });
    expect(chunks.map((c) => c.message?.content ?? '').join('')).toBe('partial');
  });
});
