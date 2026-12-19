/**
 * A DuckDuckGo bot check (HTTP 202, `#challenge-form`) is reported as a
 * BLOCK, not as "results: 0" (src/tools/impl/webSearchTool.ts,
 * src/tools/web/searchBlockedError.ts). Before this, the tool returned an empty
 * list and every agent concluded the search backend was broken.
 *
 * The real request path runs (fetchSearchResults -> postToDuckDuckGo) with
 * axios.post stubbed; there is no network.
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import axios from 'axios';

import { SEARCH_ENGINE_IDS } from '../src/services/searchEngineCatalog.ts';
import { WebSearchTool } from '../src/tools/impl/webSearchTool.ts';
import { RequestPacer } from '../src/tools/web/requestPacer.ts';
import { isSearchBlockedError, SearchBlockedError } from '../src/tools/web/searchBlockedError.ts';

const settings = {
  maxQueries: 10,
  resultsPerQuery: 15,
  requestTimeoutMs: 1000,
  perPageCharLimit: 5000,
  baseUrl: 'http://ollama.test',
  compactionModel: 'test-model',
  // These tests are about DuckDuckGo alone, so there is nowhere to fall back to.
  // Derived from the catalogue rather than hard-coded, so newly added engines
  // (e.g. marginalia/freeserp) do not silently become a fall-back target here.
  disabledEngines: SEARCH_ENGINE_IDS.filter((id) => id !== 'duckduckgo'),
};

const CAPTCHA_PAGE = '<html><body><form id="challenge-form"></form></body></html>';
const RESULT_PAGE =
  '<div class="result"><a class="result__a" href="https://example.test/r">r</a></div>';

const newTool = () =>
  new WebSearchTool({ settings, searchPacer: new RequestPacer({ minIntervalMs: 0 }) });

describe('a DuckDuckGo bot check is a block, not an empty result', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('SearchBlockedError names the backend and says it is a block', () => {
    const err = new SearchBlockedError('DuckDuckGo');
    expect(isSearchBlockedError(err)).toBe(true);
    expect(isSearchBlockedError(new Error('x'))).toBe(false);
    expect(err.message).toContain('DuckDuckGo blocked this search');
    expect(err.message).toContain('not an empty result');
    expect(err.backend).toBe('DuckDuckGo');
  });

  test('when EVERY query is blocked the call throws SearchBlockedError', async () => {
    jest.spyOn(axios, 'post').mockResolvedValue({ data: CAPTCHA_PAGE });
    await expect(newTool().run({ queries: ['a', 'b'] })).rejects.toBeInstanceOf(SearchBlockedError);
  });

  test('when only some queries are blocked the others keep their results and the block is named', async () => {
    jest.spyOn(axios, 'post').mockImplementation(async (_url, body) => ({
      data: new URLSearchParams(body).get('q') === 'blocked' ? CAPTCHA_PAGE : RESULT_PAGE,
    }));
    jest
      .spyOn(WebSearchTool.prototype, 'fetchAndExtractText')
      .mockImplementation(async (result) => ({
        url: result.url,
        finalUrl: result.url,
        title: result.title,
        snippet: result.snippet,
        text: 'page text',
        links: [],
      }));

    const out = await newTool().run({ queries: ['fine', 'blocked'] });
    const text = typeof out === 'string' ? out : JSON.stringify(out);
    expect(text).toContain('search_error: DuckDuckGo blocked this search with a bot check');
    expect(text).toContain('query: fine');
  });

  test('a bot check on page 2 keeps the page-1 results (partial results, not an error)', async () => {
    const page1 =
      '<input name="vqd" value="tok">' +
      '<div class="result"><a class="result__a" href="https://example.test/r">r</a></div>';
    let calls = 0;
    jest.spyOn(axios, 'post').mockImplementation(async () => {
      calls += 1;
      return { data: calls === 1 ? page1 : CAPTCHA_PAGE };
    });
    const tool = newTool();
    const results = await tool.fetchSearchResults('q', 15);
    expect(results).toHaveLength(1);
    expect(calls).toBe(2);
  });
});
