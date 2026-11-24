/**
 * Tests for the openai-compatible adapter's transient-error retry layer.
 *
 * WHY these tests exist: two retry layers were stacked on one request.
 * The adapter's own `withRetryAround` (3 attempts by default, configurable
 * through the `retry` block in config.json) sat UNDERNEATH the OpenAI
 * SDK's built-in retry, which was left at its default of 2. A
 * persistently-429ing endpoint therefore saw up to 3 x 3 = 9 upstream
 * requests — and the SDK's count was not configurable, while the
 * adapter's was.
 *
 * The SDK's layer is now pinned off (`maxRetries: 0` on the client), so
 * the adapter's layer is the only one. Turning it off also made the
 * adapter responsible for connection-level failures, which it did not
 * cover: the SDK's `APIConnectionError` carries no `status` (it is
 * constructed as `super(undefined, undefined, message, undefined)`) and
 * puts the underlying network error on `err.cause`, so a status-only
 * classifier never saw it.
 *
 * The fake provider is a plain `http.createServer` on 127.0.0.1 with an
 * ephemeral port: no network egress, no model, no key.
 *
 * The expected attempt count is read from the SAME config the adapter
 * reads (`loadConfig()` -> the `retry` block), so the assertions hold
 * whatever a developer's local config.json says rather than assuming a
 * hard-coded 3.
 */

import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

import { openaiCompatibleAdapter } from '../src/services/adapters/openaiCompatibleAdapter.ts';
import { loadConfig } from '../src/services/configManager.ts';

const MODEL = 'test-model';

/**
 * The adapter dumps a debug file for every failed request (the helper is
 * named for 400s but runs for any error). The directory is gitignored, but
 * a test that leaves files behind is untidy — so the files this test
 * creates are removed again.
 */
const DUMP_DIR = path.join(process.cwd(), 'logs', 'debug-dumps');

/** How the fake provider answers each request. */
let mode = 'status';
/** Every request the fake provider received, in arrival order. */
const requests = [];

let server;
let baseUrl;
/** The dump files that existed before this test ran. */
let dumpsBefore = new Set();
/** The adapter's configured attempt count — the same one it uses. */
let expectedAttempts;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    if (mode === 'destroy') {
      // Kill the socket mid-flight: the client sees a connection failure
      // with no HTTP status at all.
      req.socket.destroy();
      return;
    }
    // A retryable status. `retry-after-ms: 0` keeps the test fast —
    // the adapter honours it over its own exponential backoff.
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after-ms': '0' });
    res.end(JSON.stringify({ error: { message: 'too many requests', type: 'rate_limit_error' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const config = await loadConfig();
  const configured = config?.retry?.maxAttempts;
  expectedAttempts = typeof configured === 'number' && configured >= 1 ? configured : 3;

  if (existsSync(DUMP_DIR)) {
    dumpsBefore = new Set(readdirSync(DUMP_DIR));
  }
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));

  // Remove only the dumps this test created.
  if (existsSync(DUMP_DIR)) {
    for (const name of readdirSync(DUMP_DIR)) {
      if (!dumpsBefore.has(name)) {
        rmSync(path.join(DUMP_DIR, name), { force: true });
      }
    }
  }
});

/** Drive one non-streaming request at the fake provider. */
async function callAdapter() {
  const ctx = { baseUrl, provider: 'openai-compatible', requestId: 'retry-test' };
  const params = {
    model: MODEL,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    numCtx: 8192,
  };
  // The adapter logs the failure loudly (it dumps a debug file and prints
  // the request target). That is its job, but it is noise here.
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(openaiCompatibleAdapter.sendChat(ctx, params)).rejects.toThrow();
  } finally {
    quiet.mockRestore();
  }
}

describe('the openai-compatible adapter retries a retryable status', () => {
  test('it makes exactly the configured number of attempts, not that many squared', async () => {
    mode = 'status';
    requests.length = 0;

    await callAdapter();

    // Before the fix this was 9 (3 adapter attempts x 3 SDK attempts).
    // It is now the adapter's own count and nothing else.
    expect(requests.length).toBe(expectedAttempts);
  }, 30000);
});

describe('the openai-compatible adapter retries a connection failure', () => {
  test('a dropped connection is retried, not given up on', async () => {
    mode = 'destroy';
    requests.length = 0;

    await callAdapter();

    // Before the fix the SDK's layer covered connection failures and the
    // adapter's did not. Now that the SDK's layer is off, this count is
    // the adapter's alone — and it has to be the configured count, or a
    // dropped connection ends the turn after one attempt.
    expect(requests.length).toBe(expectedAttempts);
  }, 30000);
});
