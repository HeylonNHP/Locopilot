/**
 * Tests for how `WebSearchTool.run` schedules its work
 * (src/tools/impl/webSearchTool.ts): the queries run in PARALLEL, the
 * DuckDuckGo requests go one at a time through a pacer, the page
 * downloads are capped across all of them, the output keeps query order, and
 * one failed query does not take the others down.
 *
 * The two I/O seams (`fetchSearchResults` and `fetchAndExtractText`) are
 * replaced on the prototype; there is no network and no browser.
 */

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import axios from 'axios';

import { DEFAULT_WEB_SEARCH_PARALLEL_PAGE_FETCHES } from '../src/constants.ts';
import { WebSearchTool } from '../src/tools/impl/webSearchTool.ts';
import { RequestPacer } from '../src/tools/web/requestPacer.ts';

const settings = {
  maxQueries: 10,
  resultsPerQuery: 15,
  requestTimeoutMs: 1000,
  perPageCharLimit: 5000,
  baseUrl: 'http://ollama.test',
  compactionModel: 'test-model',
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `n` fake search results for `query`. */
function resultsFor(query, n) {
  return Array.from({ length: n }, (_, i) => ({
    title: `${query} #${i + 1}`,
    url: `https://example.test/${encodeURIComponent(query)}/${i + 1}`,
    snippet: `snippet ${i + 1}`,
  }));
}

function pageFor(result) {
  return {
    url: result.url,
    finalUrl: result.url,
    title: result.title,
    snippet: result.snippet,
    text: `text of ${result.title}`,
    links: [],
  };
}

function newTool(onProgress) {
  return new WebSearchTool({ settings, ...(onProgress ? { onProgress } : {}) });
}

describe('WebSearchTool.run scheduling', () => {
  let searchSpy;
  let pageSpy;

  beforeEach(() => {
    searchSpy = jest.spyOn(WebSearchTool.prototype, 'fetchSearchResults');
    pageSpy = jest.spyOn(WebSearchTool.prototype, 'fetchAndExtractText');
    pageSpy.mockImplementation(async (result) => pageFor(result));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('the queries run in parallel: pages of different queries load at the same time', async () => {
    searchSpy.mockImplementation(async (query) => resultsFor(query, 1));
    let loading = 0;
    let peak = 0;
    pageSpy.mockImplementation(async (result) => {
      loading += 1;
      peak = Math.max(peak, loading);
      await delay(1000);
      loading -= 1;
      return pageFor(result);
    });

    const startedAt = Date.now();
    await newTool().run({ queries: ['one', 'two', 'three'] });
    const elapsed = Date.now() - startedAt;

    // One after another this is 3 × 1000 ms. In parallel it is one page load
    // (the searches are stubbed, so the pacer is not involved).
    expect(peak).toBe(3);
    expect(elapsed).toBeLessThan(2500);
  });

  test('DuckDuckGo requests of concurrent calls go one at a time, with the gap, through one pacer', async () => {
    // The real request path (fetchSearchResults -> postToDuckDuckGo), with
    // axios.post stubbed: page 1 has fewer results than asked for and no vqd
    // token, so each query is exactly ONE DuckDuckGo request.
    searchSpy.mockRestore();
    const intervalMs = 40;
    const searchPacer = new RequestPacer({ minIntervalMs: intervalMs });
    const calls = [];
    let inFlight = 0;
    let peak = 0;
    const postSpy = jest.spyOn(axios, 'post').mockImplementation(async (_url, body) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      const start = Date.now();
      await delay(15);
      calls.push({ query: new URLSearchParams(body).get('q'), start, end: Date.now() });
      inFlight -= 1;
      return {
        data: '<div class="result"><a class="result__a" href="https://example.test/r">r</a></div>',
      };
    });
    const tool = () => new WebSearchTool({ settings, searchPacer });

    // Two calls at once, as two conversations would make them.
    await Promise.all([
      tool().run({ queries: ['a1', 'a2'] }),
      tool().run({ queries: ['b1', 'b2'] }),
    ]);

    expect(postSpy).toHaveBeenCalledTimes(4);
    expect(peak).toBe(1);
    calls.sort((x, y) => x.start - y.start);
    for (let i = 1; i < calls.length; i += 1) {
      // A couple of ms of timer slack.
      expect(calls[i].start - calls[i - 1].end).toBeGreaterThanOrEqual(intervalMs - 2);
    }
  });

  test('page loads are capped across ALL queries, not per query', async () => {
    searchSpy.mockImplementation(async (query) => resultsFor(query, 15));
    let loading = 0;
    let peak = 0;
    pageSpy.mockImplementation(async (result) => {
      loading += 1;
      peak = Math.max(peak, loading);
      await delay(5);
      loading -= 1;
      return pageFor(result);
    });

    await newTool().run({ queries: ['q1', 'q2', 'q3'] }); // 45 pages
    expect(pageSpy).toHaveBeenCalledTimes(45);
    expect(peak).toBe(DEFAULT_WEB_SEARCH_PARALLEL_PAGE_FETCHES);
  });

  test('sections and sources follow the query order even when a later query finishes first', async () => {
    searchSpy.mockImplementation(async (query) => {
      if (query === 'slow') await delay(120);
      return resultsFor(query, 2);
    });

    const output = await newTool().run({ queries: ['slow', 'fast'] });

    expect(output.indexOf('query: slow')).toBeLessThan(output.indexOf('query: fast'));
    const sources = output.slice(output.indexOf('SOURCES'));
    expect(sources.indexOf('slow #1')).toBeLessThan(sources.indexOf('fast #1'));
    expect(sources).toContain('[1] slow #1');
    expect(sources).toContain('[3] fast #1');
  });

  test('a source found by two queries is numbered once', async () => {
    const shared = { title: 'shared', url: 'https://example.test/shared', snippet: '' };
    searchSpy.mockImplementation(async () => [shared]);
    const output = await newTool().run({ queries: ['x', 'y'] });
    expect(output.match(/\[\d+] shared/g)).toHaveLength(1);
  });

  test('one failed search is reported in its section and the other queries keep their pages', async () => {
    searchSpy.mockImplementation(async (query) => {
      if (query === 'broken') throw new Error('DuckDuckGo exploded');
      return resultsFor(query, 2);
    });

    const output = await newTool().run({ queries: ['good', 'broken', 'also good'] });

    expect(output).toContain('query: broken\nresults: 0\nsearch_error: DuckDuckGo exploded');
    expect(output).toMatch(/query: good\n+results: 2/);
    expect(output).toMatch(/query: also good\n+results: 2/);
  });

  test('when EVERY search fails the first error is thrown, as before', async () => {
    searchSpy.mockImplementation(async () => {
      throw new Error('network down');
    });
    await expect(newTool().run({ queries: ['a', 'b'] })).rejects.toThrow('network down');
  });

  test('a query with no results is a "results: 0" section, not an error', async () => {
    searchSpy.mockImplementation(async (query) => (query === 'empty' ? [] : resultsFor(query, 1)));
    const output = await newTool().run({ queries: ['empty', 'full'] });
    expect(output).toContain('query: empty\nresults: 0');
    expect(output).not.toContain('search_error');
    expect(pageSpy).toHaveBeenCalledTimes(1);
  });

  test('an abort rejects the run instead of returning a partial result', async () => {
    searchSpy.mockImplementation(async (query) => {
      await delay(50);
      return resultsFor(query, 2);
    });
    const controller = new AbortController();
    const promise = newTool().run({ queries: ['a', 'b', 'c'] }, controller.signal);
    setTimeout(() => controller.abort(), 20);
    await expect(promise).rejects.toBeDefined();
  });

  test('reports progress for every query', async () => {
    searchSpy.mockImplementation(async (query) => resultsFor(query, 1));
    const messages = [];
    await newTool((m) => messages.push(m)).run({ queries: ['alpha', 'beta'] });
    expect(messages.some((m) => m.includes('(1/2)') && m.includes('alpha'))).toBe(true);
    expect(messages.some((m) => m.includes('(2/2)') && m.includes('beta'))).toBe(true);
    expect(messages.at(-1)).toBe('Web search: completed.');
  });
});
