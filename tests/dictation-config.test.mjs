/**
 * Config validation and persistence for the `dictation` block.
 *
 * Runs `PUT /api/config` in-process in a temporary directory, like
 * tests/special-token-setting.test.mjs, so the real config.json is untouched.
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
let GET;

beforeAll(async () => {
  realConfigBefore = sha(realConfig);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'locopilot-dictation-config-'));
  configFile = path.join(tmp, 'config.json');
  process.chdir(tmp);
  const { CONFIG_PATH } = await import('../src/services/paths.ts');
  expect(path.resolve(CONFIG_PATH)).toBe(path.resolve(configFile));
  ({ PUT, GET } = await import('../src/app/api/config/route.ts'));
});

afterAll(() => {
  process.chdir(repoRoot);
  fs.rmSync(tmp, { recursive: true, force: true });
  expect(sha(realConfig)).toBe(realConfigBefore);
});

beforeEach(() => {
  fs.writeFileSync(configFile, JSON.stringify({ providers: [], model: '' }));
});

const put = (body) =>
  PUT(
    new Request('http://localhost/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );

describe('dictation config validation', () => {
  test('accepts a valid dictation block and returns it', async () => {
    const res = await put({
      dictation: { enabled: true, provider: 'web-speech-local', language: 'en-AU' },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.config.dictation).toEqual({
      enabled: true,
      provider: 'web-speech-local',
      language: 'en-AU',
      vocabulary: expect.any(String),
      unloadMinutes: expect.any(Number),
    });
    const getRes = await GET();
    const getBody = await getRes.json();
    expect(getBody.config.dictation.language).toBe('en-AU');
  });

  test('fills defaults for omitted fields', async () => {
    const res = await put({ dictation: { enabled: true } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.config.dictation.provider).toBe('web-speech-local');
    expect(body.config.dictation.language).toBe('en-US');
  });

  test('rejects unknown provider and unknown keys', async () => {
    const badProvider = await put({ dictation: { provider: 'cloud-leak' } });
    expect(badProvider.status).toBe(400);
    const badProviderBody = await badProvider.json();
    expect(badProviderBody.error).toContain('dictation.provider');
    const badKey = await put({ dictation: { apiKey: 'secret' } });
    expect(badKey.status).toBe(400);
    const badKeyBody = await badKey.json();
    expect(badKeyBody.error).toContain('Unknown config keys (dictation)');
  });

  test('saves the Whisper settings and refuses bad ones', async () => {
    const good = await put({
      dictation: { provider: 'browser-whisper', vocabulary: ' Ollama. ', unloadMinutes: 0 },
    });
    expect(good.status).toBe(200);
    for (const dictation of [
      { vocabulary: 'x'.repeat(1001) },
      { vocabulary: 1 },
      { unloadMinutes: -1 },
      { unloadMinutes: 1.5 },
    ]) {
      const response = await put({ dictation });
      expect(response.status).toBe(400);
    }
  });

  test('rejects non-boolean enabled and non-string language', async () => {
    const badEnabled = await put({ dictation: { enabled: 'yes' } });
    expect(badEnabled.status).toBe(400);
    const badLang = await put({ dictation: { language: '' } });
    expect(badLang.status).toBe(400);
  });

  test('partial PUT preserves previously saved dictation settings', async () => {
    await put({ dictation: { enabled: true, language: 'en-GB' } });
    const res = await put({ yolo: true });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.config.dictation).toEqual({
      enabled: true,
      provider: 'web-speech-local',
      language: 'en-GB',
      vocabulary: expect.any(String),
      unloadMinutes: expect.any(Number),
    });
  });

  test('a partial dictation block keeps the fields it omits', async () => {
    await put({ dictation: { enabled: true, language: 'en-GB' } });
    const res = await put({ dictation: { language: 'en-AU' } });
    const body = await res.json();
    expect(body.config.dictation).toEqual({
      enabled: true,
      provider: 'web-speech-local',
      language: 'en-AU',
      vocabulary: expect.any(String),
      unloadMinutes: expect.any(Number),
    });
  });
});
