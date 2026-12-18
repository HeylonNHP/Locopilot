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
import { countInFlightBatchTokens } from '../src/services/requestInputTokens.ts';
import {
  assessWholePage,
  buildLargePageNotice,
  FetchUrlTool,
  fetchUrlToolSchema,
  getToolPrompt,
} from '../src/tools/impl/fetchUrlTool.ts';

const MODEL = 'test-model';
const trigger0 = () => computeCompactionTriggerTokens(8192);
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
  let linkCount = 0;

  const anchors = () =>
    Array.from(
      { length: linkCount },
      (_, i) =>
        `<p><a href="https://example.test/linked/page-number-${i}">Linked page number ${i} ${'with a long descriptive label '.repeat(8)}</a></p>`
    ).join('');

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(req.url);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<html><head><title>Live</title></head><body><article><p>${body}</p></article>${anchors()}</body></html>`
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

  describe('the returned string is what is measured', () => {
    // Small text, many links: the text alone fits, text + links does not.
    const trigger = computeCompactionTriggerTokens(WINDOW);
    const used = (assessed) => trigger - assessed.pageTokens;
    const t = (usedTokens) => tool({ windowTokens: WINDOW, usedTokens });

    test('links that would not fit are omitted with a visible line, the text is kept', async () => {
      body = SMALL_PAGE;
      linkCount = 50;
      try {
        const full = await run(tool({ windowTokens: WINDOW, usedTokens: 0 }));
        expect(full).toContain('Linked page number 49');
        const fullTokens = assessWholePage(full, MODEL, {
          windowTokens: WINDOW,
          usedTokens: 0,
        }).pageTokens;
        const textOnlyTokens = assessWholePage(SMALL_PAGE, MODEL, {
          windowTokens: WINDOW,
          usedTokens: 0,
        }).pageTokens;
        // Room strictly between the text alone and everything.
        const usedTokens = trigger - Math.floor((fullTokens + textOnlyTokens) / 2);
        const out = await run(t(usedTokens));
        expect(out).not.toContain('page_not_returned');
        expect(out).toContain('A short page that explains');
        expect(out).not.toContain('Linked page number 3');
        expect(out).toMatch(/links:\nomitted — 50 links, about [\d,]+ tokens, would not fit/);
        expect(out).toContain('accept_large_page=true to receive them');
        // accept_large_page returns the links.
        const accepted = await run(t(usedTokens), { accept_large_page: true });
        expect(accepted).toContain('Linked page number 49');
        expect(accepted).not.toContain('omitted —');
      } finally {
        linkCount = 0;
      }
    });

    test('text that does not fit alone gets the large-page notice, links or not', async () => {
      body = BIG_PAGE;
      linkCount = 50;
      try {
        const out = await run(t(0));
        expect(out).toContain('page_not_returned');
        expect(out).not.toContain('Linked page number');
      } finally {
        linkCount = 0;
      }
    });

    test('drift: whatever is returned without the notice fits in the room', async () => {
      body = SMALL_PAGE;
      linkCount = 120;
      try {
        for (const frac of [0, 0.5, 0.9, 0.97, 0.995]) {
          const usedTokens = Math.floor(trigger * frac);
          const out = await run(t(usedTokens));
          if (out.includes('page_not_returned')) continue;
          const a = assessWholePage(out, MODEL, { windowTokens: WINDOW, usedTokens });
          // The warning's own few tokens are the only slack allowed.
          expect(a.pageTokens).toBeLessThanOrEqual(a.roomTokens + 120);
        }
        expect(used({ pageTokens: 1 })).toBe(trigger - 1);
      } finally {
        linkCount = 0;
      }
    });
  });

  describe('a usage reporter that cannot say', () => {
    test('a zero window returns the page whole, with the unknown note and no parent warning', async () => {
      body = BIG_PAGE;
      const t = new FetchUrlTool({
        settings: settings(),
        model: MODEL,
        numCtx: 100, // the parent's tiny window must NOT be used
        contextUsage: () => ({ windowTokens: 0, usedTokens: 0 }),
      });
      const out = await run(t);
      expect(out).not.toContain('page_not_returned');
      expect(out).toContain('A long page that keeps going on');
      expect(out).toContain('the context window is unknown');
      expect(out).not.toContain('Token Warning');
      expect(out).not.toContain('Token Notice');
    });

    test('a reporter returning undefined is also unknown', async () => {
      body = BIG_PAGE;
      const t = new FetchUrlTool({
        settings: settings(),
        model: MODEL,
        numCtx: WINDOW,
        contextUsage: () => {},
      });
      const out = await run(t);
      expect(out).toContain('the context window is unknown');
      expect(out).not.toContain('page_not_returned');
    });

    test('no note when the window is known', async () => {
      body = SMALL_PAGE;
      const out = await run(tool({ windowTokens: WINDOW, usedTokens: 0 }));
      expect(out).not.toContain('the context window is unknown');
    });
  });

  test('a batch: the in-flight results are part of the usage a later call sees', async () => {
    body = SMALL_PAGE;
    const results = [];
    // Mirrors what the route's closure does: history + results collected so far.
    const t = new FetchUrlTool({
      settings: settings(),
      model: MODEL,
      numCtx: WINDOW,
      contextUsage: () => ({
        windowTokens: WINDOW,
        usedTokens: 1000 + countInFlightBatchTokens(MODEL, undefined, results),
      }),
    });
    const first = await run(t);
    expect(first).not.toContain('page_not_returned');
    // Without the in-flight tokens the second call would still fit.
    results.push(
      { role: 'tool', content: first, tool_call_id: 'a' },
      { role: 'tool', content: 'filler '.repeat(6000), tool_call_id: 'b' }
    );
    expect(1000).toBeLessThan(trigger0());
    const second = await run(t);
    expect(second).toContain('page_not_returned');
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
