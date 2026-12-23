/**
 * An image a TOOL returned must reach the model on the OpenAI-compatible
 * provider.
 *
 * THE BUG: the adapter built every tool result as
 *
 *   { type: 'function_call_output', call_id, output: msg.content || '' }
 *
 * — a plain string. The Responses API's `function_call_output.output` may
 * also be a LIST of `input_text` / `input_image` parts, and that list is
 * the ONLY way a model can see an image a tool produced (the Chat
 * Completions `role: "tool"` message cannot carry one, and a string
 * cannot either). So `fetch_image` attached the picture to the
 * conversation, the tool result said "The image has been attached and is
 * now visible to you", and the model received no pixels at all.
 *
 * The Ollama adapter was never affected: it passes the messages through
 * verbatim and Ollama does honour `images` on a tool message.
 *
 * These tests pin the fix and its fallback:
 *
 *   1. a tool result with an image becomes a content LIST;
 *   2. a tool result WITHOUT an image is still a plain string (the
 *      common case must not change shape);
 *   3. an endpoint that answers 400 to the list form is re-issued once
 *      with the media removed, and the verdict is remembered so later
 *      requests leave the media out from the start.
 *
 * The fake provider is a plain `http.createServer` on 127.0.0.1: no
 * network egress, no model, no key.
 */

import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

import { openaiCompatibleAdapter } from '../src/services/adapters/openaiCompatibleAdapter.ts';
import {
  clearToolMediaCache,
  resolveToolMediaSupport,
} from '../src/services/toolMediaCache.ts';

const MODEL = 'tool-media-model';
const DUMP_DIR = path.join(process.cwd(), 'logs', 'debug-dumps');

/** A 1x1 PNG, base64 (magic bytes: PNG). */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** Reject every request whose tool result carries media. */
let rejectToolMedia = false;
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

/**
 * True when the request carries a tool result whose output is a content
 * LIST (the multimodal form) rather than a plain string.
 */
function carriesToolMedia(body) {
  const input = Array.isArray(body?.input) ? body.input : [];
  return input.some(
    (item) =>
      item?.type === 'function_call_output' && Array.isArray(item.output)
  );
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      bodies.push(body);
      res.setHeader('content-type', 'application/json');
      if (rejectEverything || (rejectToolMedia && carriesToolMedia(body))) {
        res.writeHead(400);
        res.end(
          JSON.stringify({
            error: {
              code: null,
              message: "Invalid 'input' type: expected a string.",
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
  rejectToolMedia = false;
  clearToolMediaCache();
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

const ctx = () => ({ baseUrl, provider: 'openai-compatible', requestId: 'tool-media-test' });

/** A conversation whose last tool call returned an image. */
function paramsWithToolImage() {
  return {
    model: MODEL,
    messages: [
      // The user attached a picture too, so the test can check that the
      // user path is untouched by the tool-media change.
      { role: 'user', content: 'what is in this picture?', images: [PNG_BASE64] },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call_1', function: { name: 'fetch_image', arguments: { source: 'x' } } },
        ],
      },
      {
        role: 'tool',
        content: 'fetch_image_result:\nsource: x\nThe image has been attached.',
        tool_call_id: 'call_1',
        images: [PNG_BASE64],
      },
    ],
    tools: [],
    numCtx: 8192,
  };
}

/** A conversation whose tool call returned text only. */
function paramsWithoutToolImage() {
  const params = paramsWithToolImage();
  delete params.messages[2].images;
  return params;
}

async function quietly(fn) {
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    return await fn();
  } finally {
    quiet.mockRestore();
  }
}

describe('a tool result that carries an image', () => {
  test('reaches the model as a content list, not as a plain string', async () => {
    await quietly(() => openaiCompatibleAdapter.sendChat(ctx(), paramsWithToolImage()));

    expect(bodies).toHaveLength(1);
    const toolOutputs = bodies[0].input.filter(
      (item) => item.type === 'function_call_output'
    );
    expect(toolOutputs).toHaveLength(1);

    const output = toolOutputs[0].output;
    // The list form, not a string: a string cannot carry pixels.
    expect(Array.isArray(output)).toBe(true);

    const text = output.filter((part) => part.type === 'input_text');
    expect(text).toHaveLength(1);
    expect(text[0].text).toContain('fetch_image_result');

    const images = output.filter((part) => part.type === 'input_image');
    expect(images).toHaveLength(1);
    // A data URL carrying the base64 the tool returned.
    expect(images[0].image_url).toBe(`data:image/png;base64,${PNG_BASE64}`);
  });

  test('the user message is unaffected — it already carried its image', async () => {
    await quietly(() => openaiCompatibleAdapter.sendChat(ctx(), paramsWithToolImage()));
    const user = bodies[0].input.find((item) => item.role === 'user');
    expect(Array.isArray(user.content)).toBe(true);
    expect(user.content.filter((part) => part.type === 'input_image')).toHaveLength(1);
  });
});

describe('a tool result with no image', () => {
  test('is still a plain string — the common case must not change shape', async () => {
    await quietly(() => openaiCompatibleAdapter.sendChat(ctx(), paramsWithoutToolImage()));

    expect(bodies).toHaveLength(1);
    const toolOutputs = bodies[0].input.filter(
      (item) => item.type === 'function_call_output'
    );
    expect(toolOutputs).toHaveLength(1);
    expect(typeof toolOutputs[0].output).toBe('string');
    expect(toolOutputs[0].output).toContain('fetch_image_result');
  });
});

describe('an endpoint that rejects the multimodal tool-result form', () => {
  test('the request is re-issued once without the media, and that answer is returned', async () => {
    rejectToolMedia = true;

    const response = await quietly(() =>
      openaiCompatibleAdapter.sendChat(ctx(), paramsWithToolImage())
    );

    expect(response.message.content).toBe('ok');
    expect(bodies).toHaveLength(2);
    // First attempt carried the media, second did not.
    expect(carriesToolMedia(bodies[0])).toBe(true);
    expect(carriesToolMedia(bodies[1])).toBe(false);
    // The tool result itself survives as text.
    const output = bodies[1].input.find((item) => item.type === 'function_call_output').output;
    expect(typeof output).toBe('string');
    expect(output).toContain('fetch_image_result');
  });

  test('the verdict is remembered, so the next request leaves the media out from the start', async () => {
    rejectToolMedia = true;
    await quietly(() => openaiCompatibleAdapter.sendChat(ctx(), paramsWithToolImage()));

    expect(resolveToolMediaSupport(baseUrl, MODEL, 'openai-compatible')).toBe('unsupported');

    bodies.length = 0;
    await quietly(() => openaiCompatibleAdapter.sendChat(ctx(), paramsWithToolImage()));

    // One request, and it carried no media — the 400 is not paid twice.
    expect(bodies).toHaveLength(1);
    expect(carriesToolMedia(bodies[0])).toBe(false);
  });

  test('the streaming path does the same', async () => {
    rejectToolMedia = true;

    const stream = openaiCompatibleAdapter.sendChatStream(ctx(), paramsWithToolImage());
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
    expect(carriesToolMedia(bodies[0])).toBe(true);
    expect(carriesToolMedia(bodies[1])).toBe(false);
    expect(bodies[1].stream).toBe(true);
  });

  test('a request with no tool media is not re-issued', async () => {
    // The provider rejects everything; with no tool media in the request
    // there is nothing to strip, so no re-issue happens.
    rejectEverything = true;
    await quietly(async () => {
      await expect(
        openaiCompatibleAdapter.sendChat(ctx(), paramsWithoutToolImage())
      ).rejects.toThrow();
    });
    expect(bodies).toHaveLength(1);
  });

  test('when the retry fails too, the ORIGINAL error is thrown and nothing is remembered', async () => {
    rejectEverything = true;
    await quietly(async () => {
      await expect(
        openaiCompatibleAdapter.sendChat(ctx(), paramsWithToolImage())
      ).rejects.toThrow(/expected a string/);
    });
    expect(bodies).toHaveLength(2);
    expect(resolveToolMediaSupport(baseUrl, MODEL, 'openai-compatible')).toBe('supported');
  });
});
