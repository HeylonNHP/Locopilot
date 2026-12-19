/**
 * `PUT /api/config` saves the user's search-engine order and refuses a bad one
 * (src/app/api/config/route.ts, src/services/searchEngineCatalog.ts).
 *
 * The route is called in-process in a TEMPORARY directory. This file has NO
 * static import from `src/`, on purpose: the config path is fixed from the
 * working directory the first time `services/paths.ts` loads, so anything that
 * loads it before the `chdir` below would point the route at the REAL
 * config.json (an earlier version of this test did, and rewrote it). A guard in
 * `beforeAll` fails the whole file before any write if the path is not the
 * temporary one, and a checksum at the end shows the real file is untouched.
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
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

describe('PUT /api/config saves the engine order', () => {
  let tmp;
  let configFile;
  let PUT;
  let realConfigBefore;

  beforeAll(async () => {
    realConfigBefore = sha(realConfig);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'locopilot-engines-'));
    configFile = path.join(tmp, 'config.json');
    process.chdir(tmp);
    const { CONFIG_PATH } = await import('../src/services/paths.ts');
    // Refuse to go on if the route would write anywhere but the scratch file.
    expect(path.resolve(CONFIG_PATH)).toBe(path.resolve(configFile));
    ({ PUT } = await import('../src/app/api/config/route.ts'));
  });

  afterAll(() => {
    process.chdir(repoRoot);
    fs.rmSync(tmp, { recursive: true, force: true });
    // The real config.json was never touched.
    expect(sha(realConfig)).toBe(realConfigBefore);
  });

  const put = async (webSearch) => {
    const response = await PUT(
      new Request('http://localhost/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ webSearch }),
      })
    );
    return { status: response.status, json: await response.json() };
  };
  const stored = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));

  test('a valid order and disabled list are saved', async () => {
    const { status } = await put({
      engineOrder: ['ollama', 'duckduckgo'],
      disabledEngines: ['duckduckgo'],
    });
    expect(status).toBe(200);
    expect(stored().webSearch.engineOrder).toStrictEqual(['ollama', 'duckduckgo']);
    expect(stored().webSearch.disabledEngines).toStrictEqual(['duckduckgo']);
  });

  test.each([
    [['tavily', 'duckduckgo', 'ollama']],
    [['keenable', 'mwmbl', 'duckduckgo']],
    // The two newest engine ids (2026-12-19) take the same save path.
    [['freeserp', 'marginalia', 'duckduckgo']],
  ])('the newest engine ids are accepted by the same save path the Settings page uses: %j', async (order) => {
      const { status } = await put({ engineOrder: order, disabledEngines: [] });
      expect(status).toBe(200);
      expect(stored().webSearch.engineOrder).toStrictEqual(order);
    }
  );

  test('a save of another web-search setting keeps the stored order (partial PUT)', async () => {
    await put({ engineOrder: ['ollama', 'duckduckgo'], disabledEngines: [] });
    await put({ maxQueries: 4 });
    expect(stored().webSearch.maxQueries).toBe(4);
    expect(stored().webSearch.engineOrder).toStrictEqual(['ollama', 'duckduckgo']);
  });

  test.each([
    [{ engineOrder: ['ollama', 'bing'] }, /unknown search engine/],
    [{ engineOrder: ['ollama', 'ollama'] }, /more than once/],
    [{ disabledEngines: 'ollama' }, /must be an array/],
  ])('%j is refused with a 400 and nothing is written', async (webSearch, text) => {
    await put({ engineOrder: ['duckduckgo', 'ollama'], disabledEngines: [] });
    const before = fs.readFileSync(configFile, 'utf8');
    const { status, json } = await put(webSearch);
    expect(status).toBe(400);
    expect(json.error).toMatch(text);
    expect(fs.readFileSync(configFile, 'utf8')).toBe(before);
  });
});
