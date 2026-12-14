/**
 * The "Strip Special Model Tokens" setting (`config.json`'s
 * `stripSpecialTokens`): how it is read (src/services/specialTokenSetting.ts),
 * what it changes (`sanitizeChatMessage`, `maybeStripSpecialTokens` in
 * src/services/textUtils.ts), how it is saved (`PUT /api/config`), and the
 * regression it replaced: the per-chunk channel-label rule that dropped
 * ordinary words.
 *
 * The route is called in-process in a TEMPORARY directory, like
 * tests/web-search-engines-config.test.mjs, and for the same reason this file
 * has NO static import from `src/`: the config path is fixed from the working
 * directory the first time `services/paths.ts` loads. A guard refuses to run
 * if the path is not the temporary one, and a checksum shows the real
 * config.json is untouched.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, '..');
const realConfig = path.join(repoRoot, 'config.json');
const sha = (file) =>
  fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;

let tmp;
let configFile;
let realConfigBefore;
let PUT;
let setting;
let textUtils;

beforeAll(async () => {
  realConfigBefore = sha(realConfig);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'locopilot-special-tokens-'));
  configFile = path.join(tmp, 'config.json');
  process.chdir(tmp);
  const { CONFIG_PATH } = await import('../src/services/paths.ts');
  // Refuse to go on if anything would read or write anywhere but the scratch file.
  expect(path.resolve(CONFIG_PATH)).toBe(path.resolve(configFile));
  setting = await import('../src/services/specialTokenSetting.ts');
  textUtils = await import('../src/services/textUtils.ts');
  ({ PUT } = await import('../src/app/api/config/route.ts'));
});

afterAll(() => {
  process.chdir(repoRoot);
  fs.rmSync(tmp, { recursive: true, force: true });
  expect(sha(realConfig)).toBe(realConfigBefore);
});

beforeEach(() => {
  setting.clearSpecialTokenSettingCache();
});

const writeConfig = (value) => fs.writeFileSync(configFile, JSON.stringify(value));

describe('reading the setting', () => {
  test.each([
    ['no config.json at all', null, true],
    ['the field is absent', {}, true],
    ['true', { stripSpecialTokens: true }, true],
    ['false', { stripSpecialTokens: false }, false],
    ['a string "false" (only the boolean false turns it off)', { stripSpecialTokens: 'false' }, true],
  ])('%s → %s', (_label, config, expected) => {
    if (config === null) {
      fs.rmSync(configFile, { force: true });
    } else {
      writeConfig(config);
    }
    expect(setting.readSpecialTokenSetting(configFile)).toBe(expected);
  });

  test('a file that is not valid JSON reads as ON, the safe default', () => {
    fs.writeFileSync(configFile, '{ not json');
    expect(setting.readSpecialTokenSetting(configFile)).toBe(true);
  });

  test('a read is reused for the TTL, then the file is read again', () => {
    writeConfig({ stripSpecialTokens: false });
    expect(setting.isSpecialTokenStrippingEnabled({ path: configFile, now: 1000 })).toBe(false);
    writeConfig({ stripSpecialTokens: true });
    const ttl = setting.SPECIAL_TOKEN_SETTING_TTL_MS;
    expect(setting.isSpecialTokenStrippingEnabled({ path: configFile, now: 1000 + ttl - 1 })).toBe(
      false
    );
    expect(setting.isSpecialTokenStrippingEnabled({ path: configFile, now: 1000 + ttl })).toBe(
      true
    );
  });

  test('clearing the cache makes the next read see the file', () => {
    writeConfig({ stripSpecialTokens: false });
    expect(setting.isSpecialTokenStrippingEnabled({ path: configFile, now: 5 })).toBe(false);
    writeConfig({ stripSpecialTokens: true });
    setting.clearSpecialTokenSettingCache();
    expect(setting.isSpecialTokenStrippingEnabled({ path: configFile, now: 6 })).toBe(true);
  });
});

describe('what the setting changes', () => {
  const message = {
    role: 'assistant',
    content: 'Hello<|endoftext|> world',
    thinking: 'hmm<|channel|>',
    tool_calls: [
      {
        id: 'call-1',
        function: { name: 'read<|fim_pad|>_file', arguments: { path: 'a<|fim_middle|>.txt' } },
      },
    ],
    subagentTraces: [{ agentId: 'agent<|endoftext|>', content: 'trace<|endoftext|> text' }],
  };

  test('ON (the default) strips the text fields', () => {
    const clean = textUtils.sanitizeChatMessage(message);
    expect(clean.content).toBe('Hello world');
    expect(clean.thinking).toBe('hmm');
    expect(clean.tool_calls[0].function.arguments).toStrictEqual({ path: 'a.txt' });
    expect(clean.subagentTraces[0].content).toBe('trace text');
  });

  test('OFF keeps the tokens in the text fields', () => {
    const kept = textUtils.sanitizeChatMessage(message, { stripTokens: false });
    expect(kept.content).toBe('Hello<|endoftext|> world');
    expect(kept.thinking).toBe('hmm<|channel|>');
    expect(kept.tool_calls[0].function.arguments).toStrictEqual({ path: 'a<|fim_middle|>.txt' });
    expect(kept.subagentTraces[0].content).toBe('trace<|endoftext|> text');
  });

  test('identifiers are cleaned whatever the setting: a tool name and an agent id', () => {
    const kept = textUtils.sanitizeChatMessage(message, { stripTokens: false });
    expect(kept.tool_calls[0].function.name).toBe('read_file');
    expect(kept.subagentTraces[0].agentId).toBe('agent');
  });

  test('maybeStripSpecialTokens follows its flag', () => {
    expect(textUtils.maybeStripSpecialTokens('a<|endoftext|>b', true)).toBe('ab');
    expect(textUtils.maybeStripSpecialTokens('a<|endoftext|>b', false)).toBe('a<|endoftext|>b');
  });
});

describe('streamed chunks lose no words (the removed channel-label rule)', () => {
  // The exact split a local Ollama model (qwen3:0.6b) streamed on 2026-12-14.
  // The per-chunk label rule that used to run on it turned the sentence into
  // "I the and were fine." — live and in the saved reply.
  const chunks = [
    'I',
    ' thought',
    ' the',
    ' final',
    ' analysis',
    ' and',
    ' commentary',
    ' were',
    ' fine',
    '.',
  ];

  test.each([true, false])('every word is kept (stripping %s)', (strip) => {
    expect(chunks.map((c) => textUtils.maybeStripSpecialTokens(c, strip)).join('')).toBe(
      'I thought the final analysis and commentary were fine.'
    );
  });

  test('neither loop filters a streamed chunk for channel labels', () => {
    for (const file of ['src/app/api/chat/route.ts', 'src/tools/impl/subAgentTool.ts']) {
      const source = fs.readFileSync(path.join(repoRoot, file), 'utf8');
      expect(source).not.toMatch(/sanitizeAssistantTextFragment\(/);
      expect(source).toMatch(/maybeStripSpecialTokens\(/);
    }
  });
});

describe('PUT /api/config saves the setting', () => {
  const put = async (body) => {
    const response = await PUT(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    );
    return { status: response.status, json: await response.json() };
  };
  const stored = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));

  beforeEach(() => {
    writeConfig({ stripSpecialTokens: true });
  });

  test('false is saved and applies at once (the cache is cleared)', async () => {
    // Prime the cache with ON.
    expect(setting.isSpecialTokenStrippingEnabled()).toBe(true);
    const { status } = await put({ stripSpecialTokens: false });
    expect(status).toBe(200);
    expect(stored().stripSpecialTokens).toBe(false);
    expect(setting.isSpecialTokenStrippingEnabled()).toBe(false);
  });

  test('a save of another setting keeps it', async () => {
    await put({ stripSpecialTokens: false });
    await put({ citeSources: false });
    expect(stored().stripSpecialTokens).toBe(false);
  });

  test('a value that is not a boolean is refused', async () => {
    const { status, json } = await put({ stripSpecialTokens: 'no' });
    expect(status).toBe(400);
    expect(json.error).toMatch(/stripSpecialTokens/);
    expect(stored().stripSpecialTokens).toBe(true);
  });
});
