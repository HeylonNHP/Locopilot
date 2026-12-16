/**
 * `GET /api/context-breakdown`, driven in process.
 *
 * The route is the on-demand sibling of the breakdown the chat route attaches
 * to `done`: it measures the stored conversation, the system prompt, the merged
 * tool list and the resolved context window without making an LLM call. The
 * route is called in its real handler, in a temporary working directory with an
 * empty temporary HOME, so no developer MCP servers or skills are touched.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { enterScratchCwd } from './helpers/fakeOllama.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const moduleUrl = (relative) => pathToFileURL(path.join(here, relative)).href;

// 127.0.0.1:1 refuses at once, so provider probes fail fast and are cached.
const CONFIG = {
  numCtx: 8192,
  model: 'saved-model',
  activeProviderId: 'ollama-local',
  providers: [
    {
      id: 'ollama-local',
      name: 'Ollama Local',
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:1',
    },
    {
      id: 'second',
      name: 'Second',
      provider: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1',
      numCtx: 4096,
    },
  ],
};

let scratch;
let fakeHome;
let previousLocoPilotHome;
let GET;
let stopMCPConfigWatcher;
let getClientManager;
let createSession;
let updateSessionMessages;
let clearCapCache;
let clearVisionCache;
let isContextBreakdown;

beforeAll(async () => {
  scratch = enterScratchCwd('locopilot-context-breakdown');
  // The route imports the MCP module, whose watcher and client manager read
  // `~/.locopilot/mcp.json` and load skills from the home directory. An empty
  // temporary home keeps the suite hermetic and stops it connecting to the
  // developer's real servers.
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'locopilot-context-breakdown-home-'));
  jest.spyOn(os, 'homedir').mockReturnValue(fakeHome);
  // skillManager imports `* as os` from node:os, so spying on the module's
  // default export does not redirect its `os.homedir()` call. Its documented
  // `LOCOPILOT_HOME` override points the user-profile skills scan at the empty
  // fake home as well.
  previousLocoPilotHome = process.env.LOCOPILOT_HOME;
  process.env.LOCOPILOT_HOME = fakeHome;
  fs.writeFileSync(path.join(scratch.dir, 'config.json'), JSON.stringify(CONFIG));
  // The route reaches jsdom only through the web tools, which these tests never
  // call. A stub keeps the suite runnable on Node versions where importing the
  // real jsdom dependency fails; it must be registered before the route import.
  jest.unstable_mockModule('jsdom', () => ({
    JSDOM: class {},
    VirtualConsole: class {},
  }));
  ({ GET } = await import(moduleUrl('../src/app/api/context-breakdown/route.ts')));
  ({ stopMCPConfigWatcher } = await import(moduleUrl('../src/mcp/configWatcher.ts')));
  ({ getClientManager } = await import(moduleUrl('../src/mcp/clientManager.ts')));
  ({ createSession, updateSessionMessages } = await import(
    moduleUrl('../src/services/history.ts')
  ));
  ({ clearCapCache } = await import(moduleUrl('../src/services/capResolver.ts')));
  ({ clearVisionCache } = await import(moduleUrl('../src/services/visionCache.ts')));
  ({ isContextBreakdown } = await import(moduleUrl('../src/types/contextBreakdown.ts')));
}, 60_000);

afterAll(async () => {
  // The MCP watcher and client manager outlive the tests. Stop them BEFORE the
  // fake home is removed and the real homedir is restored: removing the home
  // fires the watcher, which would reload the developer's real `mcp.json` and
  // connect to its servers.
  stopMCPConfigWatcher?.();
  await getClientManager?.().closeAll();
  scratch?.leave();
  jest.restoreAllMocks();
  if (previousLocoPilotHome === undefined) {
    delete process.env.LOCOPILOT_HOME;
  } else {
    process.env.LOCOPILOT_HOME = previousLocoPilotHome;
  }
  try {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  } catch {
    // Best effort: it is an empty directory in the OS temp folder.
  }
});

beforeEach(() => {
  clearCapCache();
  clearVisionCache();
  fs.writeFileSync(path.join(scratch.dir, 'config.json'), JSON.stringify(CONFIG));
});

function writeConfig(config) {
  fs.writeFileSync(path.join(scratch.dir, 'config.json'), JSON.stringify(config));
}

async function getBreakdown(query = '') {
  const response = await GET(new Request(`http://localhost/api/context-breakdown${query}`));
  const body = await response.json();
  return { status: response.status, body };
}

function sliceTokens(breakdown, key) {
  return breakdown.slices.find((slice) => slice.key === key)?.tokens;
}

function expectBreakdownInvariants(breakdown) {
  expect(isContextBreakdown(breakdown)).toBe(true);
  expect(breakdown.estimated).toBe(true);
  const sum = breakdown.slices.reduce((total, slice) => total + slice.tokens, 0);
  expect(sum).toBe(breakdown.usedTokens);
  expect(breakdown.slices.map((slice) => slice.key)).toStrictEqual([
    'messages',
    'systemPrompt',
    'skills',
    'systemTools',
    'mcpTools',
    'other',
  ]);
  if (breakdown.limitTokens > 0 && breakdown.usedTokens <= breakdown.limitTokens) {
    expect(breakdown.usedTokens + breakdown.bufferTokens + breakdown.freeTokens).toBe(
      breakdown.limitTokens
    );
  } else if (breakdown.limitTokens > 0) {
    // Over-limit (the baseline prompt and tool schemas exceed an 8192 window):
    // buildContextBreakdown clamps the buffer and free space to zero.
    expect(breakdown.bufferTokens).toBe(0);
    expect(breakdown.freeTokens).toBe(0);
  }
}

describe('GET /api/context-breakdown', () => {
  test('uses the saved config model and provider when no parameters are given', async () => {
    const { status, body } = await getBreakdown();

    expect(status).toBe(200);
    expect(body.model).toBe('saved-model');
    expect(body.providerId).toBe('ollama-local');
    const { breakdown } = body;
    expect(breakdown.limitTokens).toBe(8192);
    expectBreakdownInvariants(breakdown);
    expect(breakdown.usedTokens).toBeGreaterThan(0);
    expect(sliceTokens(breakdown, 'messages')).toBe(0);
    expect(sliceTokens(breakdown, 'systemPrompt')).toBeGreaterThan(0);
    expect(sliceTokens(breakdown, 'systemTools')).toBeGreaterThan(0);
    expect(sliceTokens(breakdown, 'mcpTools')).toBe(0);
    expect(sliceTokens(breakdown, 'other')).toBe(0);
  }, 30_000);

  test('measures the stored messages of a session', async () => {
    const sessionId = createSession('breakdown session', {
      model: 'saved-model',
      providerId: 'ollama-local',
      compaction: { kind: 'inherit-default' },
      reasoningEffort: null,
      compactionReasoningEffort: null,
    });
    const words = Array.from({ length: 60 }, (_, index) => `word${index}`).join(' ');
    updateSessionMessages(sessionId, [
      { role: 'user', content: `Please summarise this: ${words}` },
      { role: 'assistant', content: `Here is the summary of that text: ${words}` },
    ]);

    const { status, body } = await getBreakdown(`?sessionId=${sessionId}&model=session-model`);

    expect(status).toBe(200);
    expect(body.model).toBe('session-model');
    expect(body.providerId).toBe('ollama-local');
    expectBreakdownInvariants(body.breakdown);
    expect(sliceTokens(body.breakdown, 'messages')).toBeGreaterThan(0);
  }, 30_000);

  test('returns 404 for a session id that does not exist', async () => {
    const { status, body } = await getBreakdown('?sessionId=987654&model=missing-session-model');

    expect(status).toBe(404);
    expect(body.error).toBe('Session with id 987654 not found.');
  });

  test('honours an explicit model and providerId override', async () => {
    const { status, body } = await getBreakdown('?model=override-model&providerId=second');

    expect(status).toBe(200);
    expect(body.model).toBe('override-model');
    expect(body.providerId).toBe('second');
    // The second provider carries its own numCtx, which is the resolved window.
    expect(body.breakdown.limitTokens).toBe(4096);
    expectBreakdownInvariants(body.breakdown);
  }, 30_000);

  test('refuses an unknown providerId with a 400 that names it', async () => {
    const { status, body } = await getBreakdown('?model=ghost-model&providerId=ghost');

    expect(status).toBe(400);
    expect(body.error).toBe('The provider "ghost" is not configured.');
  });

  test('returns 400 when the config has no model selected', async () => {
    const { model: _omitted, ...withoutModel } = CONFIG;
    writeConfig(withoutModel);

    const { status, body } = await getBreakdown();

    expect(status).toBe(400);
    expect(body.error).toBe('No model is selected.');
  });

  test('returns 400 for a freshly created config with no model selected', async () => {
    fs.rmSync(path.join(scratch.dir, 'config.json'));

    const { status, body } = await getBreakdown();

    expect(status).toBe(400);
    expect(body.error).toBe('No model is selected.');
  });

  test('returns 503 when config.json exists but is not valid JSON', async () => {
    fs.writeFileSync(path.join(scratch.dir, 'config.json'), '{ this is not json');

    const { status, body } = await getBreakdown('?model=broken-config-model');

    expect(status).toBe(503);
    expect(body.error).toMatch(/config\.json exists but could not be read/);
  });

  test('refuses a malformed sessionId with a 400', async () => {
    for (const bad of ['abc', '0', '-1', '1.5']) {
      const { status, body } = await getBreakdown(
        `?sessionId=${encodeURIComponent(bad)}&model=malformed-session-model`
      );
      expect(status).toBe(400);
      expect(body.error).toBe('Invalid session ID. Must be a positive integer.');
    }
  });

  test('leaves tools the user disabled for the main agent out of System tools', async () => {
    const baseline = await getBreakdown();
    expect(baseline.status).toBe(200);
    const baselineTools = sliceTokens(baseline.body.breakdown, 'systemTools');

    writeConfig({ ...CONFIG, tools: { disabledMain: ['web_search'] } });
    const filtered = await getBreakdown();

    expect(filtered.status).toBe(200);
    expect(sliceTokens(filtered.body.breakdown, 'systemTools')).toBeLessThan(baselineTools);
    expectBreakdownInvariants(filtered.body.breakdown);
  }, 30_000);
});
