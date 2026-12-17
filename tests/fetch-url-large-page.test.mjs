/**
 * fetch_url returns the WHOLE page by default, and withholds a page that does
 * not fit in the room the conversation has left. The withheld result is a
 * notice the MODEL reads and answers (whole page / summary / skip); there is no
 * prompt to the user.
 *
 * `assessWholePage` is the size rule and is tested directly. `FetchUrlTool` is
 * driven against a local HTTP server, so download and extraction run for real;
 * no LLM is called (a summary is not requested in any test here).
 */
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { createServer } from 'node:http';

import { computeCompactionTriggerTokens } from '../src/services/compact/budget.ts';
import {
  assessWholePage,
  buildLargePageNotice,
  FetchUrlTool,
  fetchUrlToolSchema,
  getToolPrompt,
} from '../src/tools/impl/fetchUrlTool.ts';

const MODEL = 'test-model';
const WINDOW = 8192;
const SMALL_PAGE = 'A short page that explains one small thing in plain words. '.repeat(8);
const BIG_PAGE = 'A long page that keeps going on about many different things. '.repeat(900);

describe('assessWholePage', () => {
  test('room is the compaction trigger minus what is used, not the whole window', () => {
    const trigger = computeCompactionTriggerTokens(WINDOW);
    const a = assessWholePage('hello', MODEL, { windowTokens: WINDOW, usedTokens: 1000 });
    expect(a.roomTokens).toBe(trigger - 1000);
    expect(a.roomTokens).toBeLessThan(WINDOW - 1000);
  });

  test('a small page fits an empty conversation', () => {
    const a = assessWholePage(SMALL_PAGE, MODEL, { windowTokens: WINDOW, usedTokens: 0 });
    expect(a.tooLarge).toBe(false);
    expect(a.pageTokens).toBeGreaterThan(0);
  });

  test('the same small page does not fit once the history has used the room', () => {
    const a = assessWholePage(SMALL_PAGE, MODEL, {
      windowTokens: WINDOW,
      usedTokens: computeCompactionTriggerTokens(WINDOW) - 10,
    });
    expect(a.tooLarge).toBe(true);
  });

  test('a page bigger than the room never fits, however empty the history', () => {
    const a = assessWholePage(BIG_PAGE, MODEL, { windowTokens: WINDOW, usedTokens: 0 });
    expect(a.tooLarge).toBe(true);
    expect(a.pageTokens).toBeGreaterThan(a.roomTokens);
  });

  test('a history already past the trigger leaves no room (never negative)', () => {
    const a = assessWholePage('x', MODEL, { windowTokens: WINDOW, usedTokens: WINDOW * 2 });
    expect(a.roomTokens).toBe(0);
    expect(a.tooLarge).toBe(true);
  });
});

describe('the large-page notice', () => {
  const notice = buildLargePageNotice(
    'https://example.test/big',
    'Big page',
    12345,
    { windowTokens: WINDOW, usedTokens: 2000 },
    4000
  );

  test('gives the sizes and the three choices, and carries no page text', () => {
    expect(notice).toContain('page_not_returned');
    expect(notice).toContain('12,345');
    expect(notice).toContain('accept_large_page=true');
    expect(notice).toContain('full_content=false');
    expect(notice).toMatch(/Skip the page/);
    expect(notice).not.toContain('links:');
  });
});

describe('FetchUrlTool', () => {
  let server;
  let baseUrl;
  let body;
  let hits;

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(req.url);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<html><head><title>Live</title></head><body><article><p>${body}</p></article></body></html>`
      );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const settings = () => ({
    maxQueries: 3,
    resultsPerQuery: 3,
    requestTimeoutMs: 5000,
    perPageCharLimit: 5000,
    baseUrl: 'http://ollama.test',
    compactionModel: 'model-a',
  });

  const tool = (usage) =>
    new FetchUrlTool({
      settings: settings(),
      model: MODEL,
      numCtx: WINDOW,
      ...(usage ? { contextUsage: () => usage } : {}),
    });

  const run = (t, args = {}) => {
    hits = [];
    return t.run({ url: `${baseUrl}/page`, ...args });
  };

  test('a page over the old 5,000-character limit is returned whole by default (no summary)', async () => {
    body = 'This sentence is part of a page that is longer than five thousand characters. '.repeat(
      90
    ); // ~7,000 chars, a few thousand tokens: fits an empty 8k window's room
    const out = await run(tool({ windowTokens: WINDOW, usedTokens: 0 }));
    expect(out).toContain('fetch_url_result:');
    expect(out).not.toContain('page_not_returned');
    expect(out).not.toContain('summary written by a model');
    // Every repetition is present: nothing was cut.
    expect(out.split('This sentence is part of a page').length - 1).toBe(90);
  });

  test('a page that does not fit is withheld and the notice is returned instead', async () => {
    body = BIG_PAGE;
    const out = await run(tool({ windowTokens: WINDOW, usedTokens: 0 }));
    expect(out).toContain('page_not_returned');
    expect(out).toContain(`${baseUrl}/page`);
    expect(out).not.toContain('A long page that keeps going on');
  });

  test('accept_large_page=true returns the whole page anyway', async () => {
    body = BIG_PAGE;
    const out = await run(tool({ windowTokens: WINDOW, usedTokens: 0 }), {
      accept_large_page: true,
    });
    expect(out).not.toContain('page_not_returned');
    expect(out).toContain('A long page that keeps going on');
  });

  test('a small page is withheld when the history has used the room, and uses the live usage', async () => {
    body = SMALL_PAGE;
    let used = 0;
    const t = new FetchUrlTool({
      settings: settings(),
      model: MODEL,
      numCtx: WINDOW,
      contextUsage: () => ({ windowTokens: WINDOW, usedTokens: used }),
    });
    expect(await run(t)).not.toContain('page_not_returned');
    used = computeCompactionTriggerTokens(WINDOW) - 5; // the history grew since
    expect(await run(t)).toContain('page_not_returned');
  });

  test('with no usage report, numCtx alone is used (history assumed empty)', async () => {
    body = BIG_PAGE;
    expect(await run(tool())).toContain('page_not_returned');
    body = SMALL_PAGE;
    expect(await run(tool())).not.toContain('page_not_returned');
  });

  test('with no window known at all, nothing is withheld', async () => {
    body = BIG_PAGE;
    const t = new FetchUrlTool({ settings: settings(), model: MODEL });
    expect(await run(t)).toContain('A long page that keeps going on');
  });

  test('an invalid url is still refused before anything is downloaded', async () => {
    hits = [];
    expect(await tool().run({ url: 'ftp://example.test/x' })).toContain('only http and https');
    expect(hits).toEqual([]);
  });
});

describe('the tool description', () => {
  test('says whole page by default and names the three choices', () => {
    const { description, parameters } = fetchUrlToolSchema;
    expect(description).toContain('WHOLE page');
    expect(description).toContain('accept_large_page=true');
    expect(description).toContain('full_content=false');
    expect(description).toMatch(/skip the page/);
    expect(parameters.properties.accept_large_page.type).toBe('boolean');
    expect(parameters.properties.full_content.description).toContain('Defaults to true');
  });

  test('the prompt text lists the new parameter', () => {
    expect(getToolPrompt()).toContain('accept_large_page');
  });
});
