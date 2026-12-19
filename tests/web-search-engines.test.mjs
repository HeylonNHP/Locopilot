/**
 * Search engines and their order: the catalogue rules
 * (src/services/searchEngineCatalog.ts), Ollama's web search
 * (src/tools/web/ollamaSearch.ts), Tavily, Keenable, Marginalia, Mwmbl and
 * FreeSerp (src/tools/web/*Search.ts), the fall-through between engines in
 * `WebSearchTool` (src/tools/impl/webSearchTool.ts). The config route that saves
 * the order is in tests/web-search-engines-config.test.mjs.
 *
 * No network: `axios.post` and `axios.get` are stubbed. The API keys in these
 * tests are dummies.
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import axios from 'axios';

import {
  activeSearchEngines,
  DEFAULT_ENGINE_ORDER,
  engineListProblem,
  moveEngine,
  normaliseEngineOrder,
  SEARCH_ENGINE_IDS,
} from '../src/services/searchEngineCatalog.ts';
import { WebSearchTool } from '../src/tools/impl/webSearchTool.ts';
import {
  FREESERP_SEARCH_MAX_RESULTS,
  FREESERP_SEARCH_URL,
  FREESERP_SNIPPET_MAX_CHARS,
  searchFreeSerp,
} from '../src/tools/web/freeserpSearch.ts';
import {
  KEENABLE_SEARCH_MAX_RESULTS,
  KEENABLE_SEARCH_URL,
  KEENABLE_SNIPPET_MAX_CHARS,
  KEENABLE_TITLE,
  KEENABLE_TITLE_HEADER,
  searchKeenable,
} from '../src/tools/web/keenableSearch.ts';
import {
  MARGINALIA_API_KEY_HEADER,
  MARGINALIA_KEY_EMAIL,
  MARGINALIA_PUBLIC_KEY,
  MARGINALIA_SEARCH_MAX_RESULTS,
  MARGINALIA_SEARCH_URL,
  MARGINALIA_SNIPPET_MAX_CHARS,
  marginaliaKeyFromEnv,
  searchMarginalia,
} from '../src/tools/web/marginaliaSearch.ts';
import {
  MWMBL_API_KEY_HEADER,
  MWMBL_SEARCH_MAX_RESULTS,
  MWMBL_SEARCH_URL,
  MWMBL_SNIPPET_MAX_CHARS,
  mwmblKeyFromEnv,
  searchMwmbl,
} from '../src/tools/web/mwmblSearch.ts';
import {
  findOllamaSearchTarget,
  OLLAMA_SEARCH_MAX_RESULTS,
  OLLAMA_SNIPPET_MAX_CHARS,
  searchOllama,
} from '../src/tools/web/ollamaSearch.ts';
import { RequestPacer } from '../src/tools/web/requestPacer.ts';
import { SearchBlockedError } from '../src/tools/web/searchBlockedError.ts';
import {
  SearchEnginesFailedError,
  SearchEngineUnavailableError,
} from '../src/tools/web/searchEngineErrors.ts';
import {
  searchTavily,
  TAVILY_KEYLESS_HEADER,
  TAVILY_SEARCH_MAX_RESULTS,
  TAVILY_SEARCH_URL,
  TAVILY_SNIPPET_MAX_CHARS,
  tavilyKeyFromEnv,
} from '../src/tools/web/tavilySearch.ts';

const KEY = 'DUMMY-SEARCH-KEY-NOT-REAL-98765';
const TARGET = { baseUrl: 'https://ollama.test', apiKey: KEY };

describe('the engine catalogue', () => {
  const ALL = ['duckduckgo', 'tavily', 'keenable', 'ollama', 'marginalia', 'mwmbl', 'freeserp'];

  test('no stored list gives the default order: DuckDuckGo, Tavily, Keenable, Ollama, Marginalia, Mwmbl, FreeSerp', () => {
    expect(DEFAULT_ENGINE_ORDER).toStrictEqual(ALL);
    expect(normaliseEngineOrder(undefined)).toStrictEqual(ALL);
    expect(normaliseEngineOrder('nonsense')).toStrictEqual(ALL);
    expect(activeSearchEngines(undefined, undefined)).toStrictEqual(ALL);
  });

  test('a fresh install lists every engine before and after the first save', () => {
    // Settings shows the normalised order and saves it back unchanged.
    const shown = normaliseEngineOrder(undefined);
    expect([...shown].sort()).toStrictEqual([...SEARCH_ENGINE_IDS].sort());
    expect(normaliseEngineOrder(shown)).toStrictEqual(shown);
  });

  test.each([
    [['duckduckgo', 'ollama'], ALL],
    [
      ['ollama', 'duckduckgo'],
      // The insertion rule, applied literally: each missing engine goes after
      // the engine that precedes it in the default order, so the thin-index
      // pair lands right after `ollama`, NOT at the end.
      ['ollama', 'marginalia', 'mwmbl', 'freeserp', 'duckduckgo', 'tavily', 'keenable'],
    ],
    [
      ['ollama', 'bogus', 'ollama', 'duckduckgo'],
      ['ollama', 'marginalia', 'mwmbl', 'freeserp', 'duckduckgo', 'tavily', 'keenable'],
    ],
    [
      ['ollama'],
      ['ollama', 'marginalia', 'mwmbl', 'freeserp', 'duckduckgo', 'tavily', 'keenable'],
    ],
    [[], ALL],
  ])('a stored order %j is kept and missing engines are placed: %j', (stored, expected) => {
    expect(normaliseEngineOrder(stored)).toStrictEqual(expected);
  });

  test('disabled engines are left out of the engines to try, the order is kept', () => {
    expect(activeSearchEngines(['ollama', 'duckduckgo'], ['duckduckgo'])).toStrictEqual([
      'ollama',
      'marginalia',
      'mwmbl',
      'freeserp',
      'tavily',
      'keenable',
    ]);
    expect(activeSearchEngines(undefined, ALL)).toStrictEqual([]);
  });

  test.each([
    [['ollama', 'duckduckgo'], null],
    [[], null],
    ['ollama', /must be an array/],
    [['ollama', 'ollama'], /more than once/],
    [['ollama', 'bing'], /unknown search engine/],
  ])('engineListProblem(%j)', (value, expected) => {
    const problem = engineListProblem(value, 'webSearch.engineOrder');
    if (expected === null) expect(problem).toBeNull();
    else expect(problem).toMatch(expected);
  });

  test('moveEngine moves one place and stops at the ends', () => {
    expect(moveEngine(['duckduckgo', 'ollama'], 'ollama', -1)).toStrictEqual([
      'ollama',
      'duckduckgo',
    ]);
    expect(moveEngine(['duckduckgo', 'ollama'], 'duckduckgo', -1)).toStrictEqual([
      'duckduckgo',
      'ollama',
    ]);
    expect(moveEngine(['duckduckgo', 'ollama'], 'ollama', 1)).toStrictEqual([
      'duckduckgo',
      'ollama',
    ]);
  });
});

describe('which provider Ollama search uses', () => {
  test('the first provider on ollama.com with a key, found by address, not name', () => {
    const providers = [
      {
        id: 'local',
        name: 'Local',
        provider: 'ollama',
        baseUrl: 'http://localhost:11434',
        apiKey: 'x',
      },
      { id: 'cloud-nokey', name: 'A', provider: 'ollama', baseUrl: 'https://ollama.com' },
      {
        id: 'zzz',
        name: 'Whatever',
        provider: 'ollama',
        baseUrl: 'https://ollama.com/',
        apiKey: ` ${KEY} `,
      },
    ];
    expect(findOllamaSearchTarget(providers)).toStrictEqual({
      baseUrl: 'https://ollama.com',
      apiKey: KEY,
    });
  });

  test('none when there is no key on ollama.com (a local Ollama is not used)', () => {
    expect(findOllamaSearchTarget(undefined)).toBeUndefined();
    expect(
      findOllamaSearchTarget([
        { id: 'l', name: 'L', provider: 'ollama', baseUrl: 'http://localhost:11434', apiKey: 'k' },
        {
          id: 'o',
          name: 'O',
          provider: 'openai-compatible',
          baseUrl: 'https://notollama.com',
          apiKey: 'k',
        },
      ])
    ).toBeUndefined();
  });
});

describe('searchOllama', () => {
  afterEach(() => jest.restoreAllMocks());

  const reply = (results) => ({ data: { results } });

  test('sends the documented request and maps content to a shortened snippet', async () => {
    const post = jest.spyOn(axios, 'post').mockResolvedValue(
      reply([
        {
          title: 'T1',
          url: 'https://a.test/1',
          content: 'x'.repeat(OLLAMA_SNIPPET_MAX_CHARS + 100),
        },
        { url: 'https://a.test/2' },
        { title: 'no url' },
        'junk',
      ])
    );
    const results = await searchOllama(TARGET, 'rates', 15);

    expect(post).toHaveBeenCalledTimes(1);
    const [url, body, config] = post.mock.calls[0];
    expect(url).toBe('https://ollama.test/api/web_search');
    expect(body).toStrictEqual({ query: 'rates', max_results: OLLAMA_SEARCH_MAX_RESULTS });
    expect(config.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(results).toHaveLength(2);
    expect(results[0].snippet).toHaveLength(OLLAMA_SNIPPET_MAX_CHARS);
    expect(results[1]).toStrictEqual({
      title: 'https://a.test/2',
      url: 'https://a.test/2',
      snippet: '',
    });
  });

  test('asks for no more than it needs, and never less than one', async () => {
    const post = jest.spyOn(axios, 'post').mockResolvedValue(reply([]));
    await searchOllama(TARGET, 'q', 3);
    await searchOllama(TARGET, 'q', 0);
    expect(post.mock.calls[0][1].max_results).toBe(3);
    expect(post.mock.calls[1][1].max_results).toBe(1);
  });

  test('with no provider it says what is missing, and sends nothing', async () => {
    const post = jest.spyOn(axios, 'post');
    await expect(searchOllama(undefined, 'q', 5)).rejects.toBeInstanceOf(
      SearchEngineUnavailableError
    );
    expect(post).not.toHaveBeenCalled();
  });

  test('a reply with no results list is an error, not "no results"', async () => {
    jest.spyOn(axios, 'post').mockResolvedValue({ data: { oops: true } });
    await expect(searchOllama(TARGET, 'q', 5)).rejects.toThrow(/no results list/);
  });

  test.each([
    [401, /key was refused/],
    [429, /rate limit or the free allowance/],
    [500, /request failed/],
  ])(
    'HTTP %i becomes a plain message and the key is nowhere in the error',
    async (status, text) => {
      const axiosError = new axios.AxiosError(
        'Request failed',
        'ERR_BAD_REQUEST',
        { headers: { Authorization: `Bearer ${KEY}` } },
        { headers: { Authorization: `Bearer ${KEY}` } },
        { status, data: { error: 'nope' }, headers: {}, config: {} }
      );
      jest.spyOn(axios, 'post').mockRejectedValue(axiosError);

      const err = await searchOllama(TARGET, 'q', 5).catch((err_) => err_);
      expect(err.message).toMatch(text);
      expect(err.status).toBe(status);
      // Nothing the error holds, own properties and cause included, has the key.
      expect(err.cause).toBeUndefined();
      expect(err.config).toBeUndefined();
      expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain(KEY);
    }
  );

  test('a dropped connection says it could not be reached', async () => {
    jest
      .spyOn(axios, 'post')
      .mockRejectedValue(new axios.AxiosError('boom', 'ECONNABORTED', { headers: {} }));
    await expect(searchOllama(TARGET, 'q', 5)).rejects.toThrow(
      /could not be reached \(timed out\)/
    );
  });
});

describe('searchTavily', () => {
  afterEach(() => jest.restoreAllMocks());

  const reply = (results) => ({ data: { results } });

  test('keyless: no credential, the keyless header, and content shortened to a snippet', async () => {
    const post = jest.spyOn(axios, 'post').mockResolvedValue(
      reply([
        {
          title: 'T1',
          url: 'https://t.test/1',
          content: 'x'.repeat(TAVILY_SNIPPET_MAX_CHARS + 100),
        },
        { url: 'https://t.test/2' },
        { title: 'no url' },
        'junk',
      ])
    );
    const results = await searchTavily(undefined, 'rates', 15);

    expect(post).toHaveBeenCalledTimes(1);
    const [url, body, config] = post.mock.calls[0];
    expect(url).toBe(TAVILY_SEARCH_URL);
    // `basic` is 1 credit; the free 1,000 credits must stay 1,000 searches.
    expect(body).toStrictEqual({ query: 'rates', max_results: 15, search_depth: 'basic' });
    expect(config.headers[TAVILY_KEYLESS_HEADER]).toBe('keyless');
    expect(config.headers.Authorization).toBeUndefined();
    expect(results).toHaveLength(2);
    expect(results[0].snippet).toHaveLength(TAVILY_SNIPPET_MAX_CHARS);
    expect(results[1]).toStrictEqual({
      title: 'https://t.test/2',
      url: 'https://t.test/2',
      snippet: '',
    });
  });

  test('with a key it sends the Bearer token and no keyless header', async () => {
    const post = jest.spyOn(axios, 'post').mockResolvedValue(reply([]));
    await searchTavily(KEY, 'q', 3);
    const config = post.mock.calls[0][2];
    expect(config.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(config.headers[TAVILY_KEYLESS_HEADER]).toBeUndefined();
  });

  test('asks for no more than Tavily allows, and never less than one', async () => {
    const post = jest.spyOn(axios, 'post').mockResolvedValue(reply([]));
    await searchTavily(undefined, 'q', 50);
    await searchTavily(undefined, 'q', 0);
    expect(post.mock.calls[0][1].max_results).toBe(TAVILY_SEARCH_MAX_RESULTS);
    expect(post.mock.calls[1][1].max_results).toBe(1);
  });

  test('a reply with no results list is an error, not "no results"', async () => {
    jest.spyOn(axios, 'post').mockResolvedValue({ data: { oops: true } });
    await expect(searchTavily(undefined, 'q', 5)).rejects.toThrow(/no results list/);
  });

  test('the hourly cap says when it resets, and holds no credential', async () => {
    const capped = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: { Authorization: `Bearer ${KEY}` } },
      { headers: { Authorization: `Bearer ${KEY}` } },
      {
        status: 429,
        data: {
          error: { code: 'hourly_cap_reached', message: 'You reached the hourly keyless limit.' },
        },
        headers: { 'retry-after': '63' },
        config: {},
      }
    );
    jest.spyOn(axios, 'post').mockRejectedValue(capped);

    const err = await searchTavily(KEY, 'q', 5).catch((err_) => err_);
    expect(err.message).toMatch(/free hourly allowance is used up/);
    expect(err.message).toMatch(/resets in about 63 s/);
    expect(err.message).toContain('TAVILY_API_KEY');
    expect(err.status).toBe(429);
    expect(err.cause).toBeUndefined();
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain(KEY);
  });

  test.each([
    [401, /the API key was refused/],
    [429, /rate limit or the free allowance/],
    [500, /the request failed/],
  ])(
    'HTTP %i becomes a plain message and the key is nowhere in the error',
    async (status, text) => {
      const axiosError = new axios.AxiosError(
        'Request failed',
        'ERR_BAD_REQUEST',
        { headers: { Authorization: `Bearer ${KEY}` } },
        { headers: { Authorization: `Bearer ${KEY}` } },
        { status, data: { error: { code: 'nope', message: 'nope' } }, headers: {}, config: {} }
      );
      jest.spyOn(axios, 'post').mockRejectedValue(axiosError);

      const err = await searchTavily(KEY, 'q', 5).catch((err_) => err_);
      expect(err.message).toMatch(text);
      expect(err.status).toBe(status);
      expect(err.cause).toBeUndefined();
      expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain(KEY);
    }
  );

  test('a dropped connection says it could not be reached', async () => {
    jest
      .spyOn(axios, 'post')
      .mockRejectedValue(new axios.AxiosError('boom', 'ECONNABORTED', { headers: {} }));
    await expect(searchTavily(undefined, 'q', 5)).rejects.toThrow(
      /could not be reached \(timed out\)/
    );
  });
});

describe('the Tavily key comes from the environment', () => {
  test('absent, blank or whitespace means keyless mode, not an empty key', () => {
    expect(tavilyKeyFromEnv({})).toBeUndefined();
    expect(tavilyKeyFromEnv({ TAVILY_API_KEY: '' })).toBeUndefined();
    expect(tavilyKeyFromEnv({ TAVILY_API_KEY: '   ' })).toBeUndefined();
  });

  test('a real key is trimmed', () => {
    expect(tavilyKeyFromEnv({ TAVILY_API_KEY: '  tvly-abc  ' })).toBe('tvly-abc');
  });
});

describe('searchKeenable', () => {
  afterEach(() => jest.restoreAllMocks());

  const reply = (results) => ({ data: { results } });

  test('keyless: no Authorization, the app name in its header, snippet shortened', async () => {
    const post = jest.spyOn(axios, 'post').mockResolvedValue(
      reply([
        {
          title: 'K1',
          url: 'https://k.test/1',
          snippet: 'x'.repeat(KEENABLE_SNIPPET_MAX_CHARS + 100),
          description: '',
        },
        { url: 'https://k.test/2', snippet: 'plain' },
        { title: 'no url' },
        'junk',
      ])
    );
    const results = await searchKeenable('rates', 15);

    expect(post).toHaveBeenCalledTimes(1);
    const [url, body, config] = post.mock.calls[0];
    expect(url).toBe(KEENABLE_SEARCH_URL);
    // `mode` must be one of the two the endpoint accepts; `realtime` answered fastest.
    expect(body).toStrictEqual({ query: 'rates', mode: 'realtime', max_results: 15 });
    expect(config.headers[KEENABLE_TITLE_HEADER]).toBe(KEENABLE_TITLE);
    expect(config.headers.Authorization).toBeUndefined();
    expect(results).toHaveLength(2);
    expect(results[0].snippet).toHaveLength(KEENABLE_SNIPPET_MAX_CHARS);
    // `description` is empty in every real call; `snippet` is the text.
    expect(results[1]).toStrictEqual({
      title: 'https://k.test/2',
      url: 'https://k.test/2',
      snippet: 'plain',
    });
  });

  test('asks for no more than it needs, and never less than one', async () => {
    const post = jest.spyOn(axios, 'post').mockResolvedValue(reply([]));
    await searchKeenable('q', 50);
    await searchKeenable('q', 0);
    expect(post.mock.calls[0][1].max_results).toBe(KEENABLE_SEARCH_MAX_RESULTS);
    expect(post.mock.calls[1][1].max_results).toBe(1);
  });

  test('a reply with no results list is an error, not "no results"', async () => {
    jest.spyOn(axios, 'post').mockResolvedValue({ data: { oops: true } });
    await expect(searchKeenable('q', 5)).rejects.toThrow(/no results list/);
  });

  test('the hourly cap says when it resets', async () => {
    const capped = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: {} },
      {},
      {
        status: 429,
        data: {
          error: 'Too many requests',
          message: 'hourly limit',
          code: 'public_rate_limit_hourly',
        },
        headers: { 'retry-after': '1800' },
        config: {},
      }
    );
    jest.spyOn(axios, 'post').mockRejectedValue(capped);

    const err = await searchKeenable('q', 5).catch((err_) => err_);
    expect(err.message).toMatch(/free hourly allowance/);
    expect(err.message).toMatch(/resets in about 1800 s/);
    expect(err.status).toBe(429);
    expect(err.cause).toBeUndefined();
  });

  test('a per-second throttle is not called an hourly allowance', async () => {
    // Both limits answer 429; only this one carries a second-scale `retry-after`.
    const throttled = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: {} },
      {},
      {
        status: 429,
        data: { error: 'slow down', message: 'slow down', code: 'public_rate_limit_per_second' },
        headers: { 'retry-after': '1' },
        config: {},
      }
    );
    jest.spyOn(axios, 'post').mockRejectedValue(throttled);

    const err = await searchKeenable('q', 5).catch((err_) => err_);
    expect(err.message).toMatch(/rate-limited this address/);
    expect(err.message).toMatch(/retry in about 1 s/);
    expect(err.message).not.toMatch(/hourly allowance/);
    expect(err.message).not.toMatch(/turn this engine off/);
  });

  test('a rejected parameter says the module may be out of date, not just "failed"', async () => {
    const bad = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: {} },
      {},
      {
        status: 400,
        data: {
          error: 'Bad request',
          message: '"mode": is not a supported search mode',
          code: 'invalid_parameter',
        },
        headers: {},
        config: {},
      }
    );
    jest.spyOn(axios, 'post').mockRejectedValue(bad);

    const err = await searchKeenable('q', 5).catch((err_) => err_);
    expect(err.message).toMatch(/a parameter this engine sends is no longer accepted/);
    expect(err.status).toBe(400);
  });

  test('a dropped connection says it could not be reached', async () => {
    jest
      .spyOn(axios, 'post')
      .mockRejectedValue(new axios.AxiosError('boom', 'ECONNABORTED', { headers: {} }));
    await expect(searchKeenable('q', 5)).rejects.toThrow(/could not be reached \(timed out\)/);
  });
});

describe('searchMwmbl', () => {
  afterEach(() => jest.restoreAllMocks());

  const reply = (results) => ({ data: { results } });

  test('anonymous: GET with only q, no key header, content shortened to a snippet', async () => {
    const get = jest.spyOn(axios, 'get').mockResolvedValue(
      reply([
        {
          title: 'M1',
          url: 'https://m.test/1',
          content: 'x'.repeat(MWMBL_SNIPPET_MAX_CHARS + 50),
        },
        { url: 'https://m.test/2' },
        { title: 'no url' },
      ])
    );
    const results = await searchMwmbl(undefined, 'rates', 5);

    expect(get).toHaveBeenCalledTimes(1);
    const [url, config] = get.mock.calls[0];
    expect(url).toBe(MWMBL_SEARCH_URL);
    // `q` is the only parameter the API documents.
    expect(config.params).toStrictEqual({ q: 'rates' });
    expect(config.headers[MWMBL_API_KEY_HEADER]).toBeUndefined();
    expect(results).toHaveLength(2);
    expect(results[0].snippet).toHaveLength(MWMBL_SNIPPET_MAX_CHARS);
  });

  test('with a key it goes in the X-API-Key header', async () => {
    const get = jest.spyOn(axios, 'get').mockResolvedValue(reply([]));
    await searchMwmbl(KEY, 'q', 3);
    expect(get.mock.calls[0][1].headers[MWMBL_API_KEY_HEADER]).toBe(KEY);
  });

  test('a long answer is cut to the limit, and the ask is capped at the module maximum', async () => {
    const many = Array.from({ length: 34 }, (_, i) => ({
      title: `r${i}`,
      url: `https://m.test/${i}`,
      content: 'c',
    }));
    const get = jest.spyOn(axios, 'get').mockResolvedValue(reply(many));
    // One real answer held 34 results, so the cap is enforced here, not by the API.
    expect(await searchMwmbl(undefined, 'q', 3)).toHaveLength(3);
    expect(await searchMwmbl(undefined, 'q', 999)).toHaveLength(MWMBL_SEARCH_MAX_RESULTS);
    expect(get).toHaveBeenCalledTimes(2);
  });

  test('a reply with no results list is an error, not "no results"', async () => {
    jest.spyOn(axios, 'get').mockResolvedValue({ data: { oops: true } });
    await expect(searchMwmbl(undefined, 'q', 5)).rejects.toThrow(/no results list/);
  });

  test('the monthly allowance says so, names the key, and holds no key itself', async () => {
    const capped = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: { [MWMBL_API_KEY_HEADER]: KEY } },
      { headers: { [MWMBL_API_KEY_HEADER]: KEY } },
      { status: 429, data: {}, headers: {}, config: {} }
    );
    jest.spyOn(axios, 'get').mockRejectedValue(capped);

    const err = await searchMwmbl(KEY, 'q', 5).catch((err_) => err_);
    expect(err.message).toMatch(/monthly allowance is used up/);
    expect(err.message).toContain('MWMBL_API_KEY');
    expect(err.status).toBe(429);
    expect(err.cause).toBeUndefined();
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain(KEY);
  });

  test('a per-second throttle is not called a monthly allowance', async () => {
    // The anonymous tier allows 1 request a second; a 429 with a small
    // `retry-after` is that limit, not the monthly pool.
    const throttled = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: {} },
      {},
      { status: 429, data: {}, headers: { 'retry-after': '1' }, config: {} }
    );
    jest.spyOn(axios, 'get').mockRejectedValue(throttled);

    const err = await searchMwmbl(undefined, 'q', 5).catch((err_) => err_);
    expect(err.message).toMatch(/rate-limited this address/);
    expect(err.message).toMatch(/retry in about 1 s/);
    expect(err.message).not.toMatch(/monthly allowance/);
  });

  test('a refused key is named as the key, not as the allowance', async () => {
    const refused = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: {} },
      {},
      { status: 401, data: { error: 'unauthorized' }, headers: {}, config: {} }
    );
    jest.spyOn(axios, 'get').mockRejectedValue(refused);

    const err = await searchMwmbl(KEY, 'q', 5).catch((err_) => err_);
    expect(err.message).toMatch(/API key was refused/);
    expect(err.message).toContain('unauthorized');
  });

  test('a dropped connection says it could not be reached', async () => {
    jest
      .spyOn(axios, 'get')
      .mockRejectedValue(new axios.AxiosError('boom', 'ECONNABORTED', { headers: {} }));
    await expect(searchMwmbl(undefined, 'q', 5)).rejects.toThrow(
      /could not be reached \(timed out\)/
    );
  });
});

describe('the Mwmbl key comes from the environment', () => {
  test('absent, blank or whitespace means the anonymous tier, not an empty key', () => {
    expect(mwmblKeyFromEnv({})).toBeUndefined();
    expect(mwmblKeyFromEnv({ MWMBL_API_KEY: '' })).toBeUndefined();
    expect(mwmblKeyFromEnv({ MWMBL_API_KEY: '   ' })).toBeUndefined();
  });

  test('a real key is trimmed', () => {
    expect(mwmblKeyFromEnv({ MWMBL_API_KEY: '  mw-abc  ' })).toBe('mw-abc');
  });
});

describe('searchMarginalia', () => {
  afterEach(() => jest.restoreAllMocks());

  const reply = (results) => ({ data: { query: 'q', license: 'CC-BY-NC-SA', results } });

  test('GET with query, count and the API-Key header; description becomes the snippet', async () => {
    const get = jest.spyOn(axios, 'get').mockResolvedValue(
      reply([
        {
          title: 'G1',
          url: 'https://g.test/1',
          description: 'x'.repeat(MARGINALIA_SNIPPET_MAX_CHARS + 50),
        },
        { url: 'https://g.test/2' },
        { title: 'no url' },
      ])
    );
    const results = await searchMarginalia(KEY, 'rates', 5);

    expect(get).toHaveBeenCalledTimes(1);
    const [url, config] = get.mock.calls[0];
    expect(url).toBe(MARGINALIA_SEARCH_URL);
    expect(config.params).toStrictEqual({ query: 'rates', count: 5 });
    expect(config.headers[MARGINALIA_API_KEY_HEADER]).toBe(KEY);
    expect(results).toHaveLength(2);
    expect(results[0].snippet).toHaveLength(MARGINALIA_SNIPPET_MAX_CHARS);
    expect(results[1]).toStrictEqual({
      title: 'https://g.test/2',
      url: 'https://g.test/2',
      snippet: '',
    });
  });

  test('no key or a blank one means the shared public key, and the engine is still tried', async () => {
    const get = jest.spyOn(axios, 'get').mockResolvedValue(reply([]));
    await searchMarginalia(undefined, 'q', 3);
    expect(get.mock.calls[0][1].headers[MARGINALIA_API_KEY_HEADER]).toBe(MARGINALIA_PUBLIC_KEY);
    await searchMarginalia('   ', 'q', 3);
    expect(get.mock.calls[1][1].headers[MARGINALIA_API_KEY_HEADER]).toBe(MARGINALIA_PUBLIC_KEY);
  });

  test('the ask is capped at the module maximum, and never less than one', async () => {
    const get = jest.spyOn(axios, 'get').mockResolvedValue(reply([]));
    await searchMarginalia(undefined, 'q', 50);
    await searchMarginalia(undefined, 'q', 0);
    expect(get.mock.calls[0][1].params.count).toBe(MARGINALIA_SEARCH_MAX_RESULTS);
    expect(get.mock.calls[1][1].params.count).toBe(1);
  });

  test('an empty results list is an answer, not an error', async () => {
    jest.spyOn(axios, 'get').mockResolvedValue(reply([]));
    expect(await searchMarginalia(undefined, 'q', 5)).toStrictEqual([]);
  });

  test('a reply with no results list is an error, not "no results"', async () => {
    jest.spyOn(axios, 'get').mockResolvedValue({ data: { oops: true } });
    await expect(searchMarginalia(undefined, 'q', 5)).rejects.toThrow(/no results list/);
  });

  test('429 on the public key says the shared quota is dry and names the email key hint', async () => {
    // The real body of a 429 here is plain text, not JSON (measured 2026-12-19).
    const capped = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: { [MARGINALIA_API_KEY_HEADER]: MARGINALIA_PUBLIC_KEY } },
      { headers: { [MARGINALIA_API_KEY_HEADER]: MARGINALIA_PUBLIC_KEY } },
      { status: 429, data: 'QPM Limit Exceeded', headers: {}, config: {} }
    );
    jest.spyOn(axios, 'get').mockRejectedValue(capped);

    const err = await searchMarginalia(undefined, 'q', 5).catch((err_) => err_);
    expect(err.message).toMatch(/shared public quota is exhausted/);
    expect(err.message).toContain(MARGINALIA_KEY_EMAIL);
    expect(err.message).toContain('MARGINALIA_API_KEY');
    expect(err.status).toBe(429);
    expect(err.cause).toBeUndefined();
  });

  test('429 with a personal key is the normal message: no public-quota hint', async () => {
    const capped = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: { [MARGINALIA_API_KEY_HEADER]: KEY } },
      {},
      { status: 429, data: 'QPM Limit Exceeded', headers: { 'retry-after': '45' }, config: {} }
    );
    jest.spyOn(axios, 'get').mockRejectedValue(capped);

    const err = await searchMarginalia(KEY, 'q', 5).catch((err_) => err_);
    expect(err.message).toMatch(/rate-limited this address/);
    expect(err.message).toMatch(/resets in about 45 s/);
    expect(err.message).not.toMatch(/shared public quota/);
    expect(err.status).toBe(429);
    // The personal key is nowhere in the error, own properties included.
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain(KEY);
  });

  test('a refused key is named as the key, not as the quota', async () => {
    const refused = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: {} },
      {},
      { status: 401, data: { error: 'unauthorized' }, headers: {}, config: {} }
    );
    jest.spyOn(axios, 'get').mockRejectedValue(refused);

    const err = await searchMarginalia(KEY, 'q', 5).catch((err_) => err_);
    expect(err.message).toMatch(/API key was refused/);
    expect(err.message).toContain('MARGINALIA_API_KEY');
    expect(err.message).toContain('unauthorized');
  });

  test('a dropped connection says it could not be reached', async () => {
    jest
      .spyOn(axios, 'get')
      .mockRejectedValue(new axios.AxiosError('boom', 'ECONNABORTED', { headers: {} }));
    await expect(searchMarginalia(undefined, 'q', 5)).rejects.toThrow(
      /could not be reached \(timed out\)/
    );
  });
});

describe('the Marginalia key comes from the environment', () => {
  test('absent, blank or whitespace means the shared public key, not an empty one', () => {
    expect(marginaliaKeyFromEnv({})).toBe('public');
    expect(marginaliaKeyFromEnv({ MARGINALIA_API_KEY: '' })).toBe('public');
    expect(marginaliaKeyFromEnv({ MARGINALIA_API_KEY: '   ' })).toBe('public');
  });

  test('a real key is trimmed', () => {
    expect(marginaliaKeyFromEnv({ MARGINALIA_API_KEY: '  mg-abc  ' })).toBe('mg-abc');
  });
});

describe('searchFreeSerp', () => {
  afterEach(() => jest.restoreAllMocks());

  const reply = (results) => ({ data: { ok: true, total: results.length, count: results.length, results } });

  test('keyless: GET with index, q and size; snippet shortened, blank title falls back to URL', async () => {
    const get = jest.spyOn(axios, 'get').mockResolvedValue(
      reply([
        {
          title: 'F1',
          url: 'https://f.test/1',
          snippet: 'x'.repeat(FREESERP_SNIPPET_MAX_CHARS + 50),
        },
        { url: 'https://f.test/2' },
        { title: 'no url' },
      ])
    );
    const results = await searchFreeSerp('rates', 5);

    expect(get).toHaveBeenCalledTimes(1);
    const [url, config] = get.mock.calls[0];
    expect(url).toBe(FREESERP_SEARCH_URL);
    expect(config.params).toStrictEqual({ index: 'web', q: 'rates', size: 5 });
    expect(results).toHaveLength(2);
    expect(results[0].snippet).toHaveLength(FREESERP_SNIPPET_MAX_CHARS);
    expect(results[1]).toStrictEqual({
      title: 'https://f.test/2',
      url: 'https://f.test/2',
      snippet: '',
    });
  });

  test('the ask is capped at the module maximum, and never less than one', async () => {
    const get = jest.spyOn(axios, 'get').mockResolvedValue(reply([]));
    await searchFreeSerp('q', 50);
    await searchFreeSerp('q', 0);
    expect(get.mock.calls[0][1].params.size).toBe(FREESERP_SEARCH_MAX_RESULTS);
    expect(get.mock.calls[1][1].params.size).toBe(1);
  });

  test('ok:true with an empty or missing results list is an answer, never an error', async () => {
    jest.spyOn(axios, 'get').mockResolvedValue({ data: { ok: true, total: 0, count: 0 } });
    expect(await searchFreeSerp('q', 5)).toStrictEqual([]);
  });

  test('ok:false is a failed search with the service’s own text, not "no results"', async () => {
    jest
      .spyOn(axios, 'get')
      .mockResolvedValue({ data: { ok: false, error: 'query too long', results: [] } });
    const err = await searchFreeSerp('q', 5).catch((err_) => err_);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/reported a failed search/);
    expect(err.message).toContain('query too long');
  });

  test('a long answer is cut to the limit', async () => {
    const many = Array.from({ length: 34 }, (_, i) => ({
      title: `r${i}`,
      url: `https://f.test/${i}`,
      snippet: 'c',
    }));
    const get = jest.spyOn(axios, 'get').mockResolvedValue(reply(many));
    expect(await searchFreeSerp('q', 3)).toHaveLength(3);
    expect(await searchFreeSerp('q', 999)).toHaveLength(FREESERP_SEARCH_MAX_RESULTS);
    expect(get).toHaveBeenCalledTimes(2);
  });

  test.each([
    [429, /rate-limited this address/],
    [500, /the request failed/],
  ])('HTTP %i becomes a plain message, and the server text is capped at 200 chars', async (status, text) => {
    const failed = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: {} },
      {},
      {
        status,
        data: { error: 'x'.repeat(400) },
        headers: status === 429 ? { 'retry-after': '12' } : {},
        config: {},
      }
    );
    jest.spyOn(axios, 'get').mockRejectedValue(failed);

    const err = await searchFreeSerp('q', 5).catch((err_) => err_);
    expect(err.message).toMatch(text);
    expect(err.status).toBe(status);
    expect(err.message).toMatch(/x{200}\)?\.$/);
    expect(err.message).not.toMatch(/x{201}/);
    expect(err.cause).toBeUndefined();
  });

  test('a dropped connection says it could not be reached', async () => {
    jest
      .spyOn(axios, 'get')
      .mockRejectedValue(new axios.AxiosError('boom', 'ECONNABORTED', { headers: {} }));
    await expect(searchFreeSerp('q', 5)).rejects.toThrow(
      /could not be reached \(timed out\)/
    );
  });
});describe('WebSearchTool tries the engines in the user’s order', () => {
  const CAPTCHA = '<html><body><form id="challenge-form"></form></body></html>';
  const DDG_PAGE =
    '<div class="result"><a class="result__a" href="https://ddg.test/r">DDG result</a></div>';
  const OLLAMA_RESULTS = [
    { title: 'Ollama result', url: 'https://ollama-hit.test/r', content: 's' },
  ];
  const TAVILY_RESULTS = [
    { title: 'Tavily result', url: 'https://tavily-hit.test/r', content: 's' },
  ];
  const KEENABLE_RESULTS = [
    { title: 'Keenable result', url: 'https://keenable-hit.test/r', snippet: 's' },
  ];
  const MARGINALIA_RESULTS = [
    { title: 'Marginalia result', url: 'https://marginalia-hit.test/r', description: 's' },
  ];
  const MWMBL_RESULTS = [{ title: 'Mwmbl result', url: 'https://mwmbl-hit.test/r', content: 's' }];
  const FREESERP_RESULTS = [
    { title: 'FreeSerp result', url: 'https://freeserp-hit.test/r', snippet: 's' },
  ];

  const settings = (extra = {}) => ({
    maxQueries: 5,
    resultsPerQuery: 5,
    requestTimeoutMs: 1000,
    perPageCharLimit: 5000,
    baseUrl: 'http://ollama.test',
    compactionModel: 'test-model',
    ollamaSearch: TARGET,
    ...extra,
  });
  const newTool = (extra, onProgress) =>
    new WebSearchTool({
      settings: settings(extra),
      searchPacer: new RequestPacer({ minIntervalMs: 0 }),
      ...(onProgress ? { onProgress } : {}),
    });

  /** Stub the engines' requests by address; `calls` records which engine was reached. */
  function stubEngines({
    ddg = DDG_PAGE,
    ollama = OLLAMA_RESULTS,
    tavily = TAVILY_RESULTS,
    keenable = KEENABLE_RESULTS,
    marginalia = MARGINALIA_RESULTS,
    mwmbl = MWMBL_RESULTS,
    freeserp = FREESERP_RESULTS,
  } = {}) {
    const calls = [];
    jest.spyOn(axios, 'post').mockImplementation(async (url) => {
      if (String(url).includes('duckduckgo')) {
        calls.push('duckduckgo');
        if (ddg instanceof Error) throw ddg;
        return { data: ddg };
      }
      if (String(url).includes('tavily')) {
        calls.push('tavily');
        if (tavily instanceof Error) throw tavily;
        return { data: { results: tavily } };
      }
      if (String(url).includes('keenable')) {
        calls.push('keenable');
        if (keenable instanceof Error) throw keenable;
        return { data: { results: keenable } };
      }
      calls.push('ollama');
      if (ollama instanceof Error) throw ollama;
      return { data: { results: ollama } };
    });
    // Three engines GET: Marginalia, Mwmbl and FreeSerp.
    jest.spyOn(axios, 'get').mockImplementation(async (url) => {
      if (String(url).includes('marginalia')) {
        calls.push('marginalia');
        if (marginalia instanceof Error) throw marginalia;
        return { data: { results: marginalia } };
      }
      if (String(url).includes('mwmbl')) {
        calls.push('mwmbl');
        if (mwmbl instanceof Error) throw mwmbl;
        return { data: { results: mwmbl } };
      }
      if (String(url).includes('freeserp')) {
        calls.push('freeserp');
        if (freeserp instanceof Error) throw freeserp;
        return { data: { ok: true, results: freeserp } };
      }
      throw new Error(`unexpected GET ${String(url)}`);
    });
    jest.spyOn(WebSearchTool.prototype, 'fetchAndExtractText').mockImplementation(async (r) => ({
      url: r.url,
      finalUrl: r.url,
      title: r.title,
      snippet: r.snippet,
      text: `text of ${r.title}`,
      links: [],
    }));
    return calls;
  }

  afterEach(() => jest.restoreAllMocks());

  test('the default order asks DuckDuckGo first and stops there when it answers', async () => {
    const calls = stubEngines();
    const out = await newTool().run({ queries: ['q'] });
    expect(calls).toStrictEqual(['duckduckgo']);
    expect(out).toContain('DDG result');
  });

  test('Ollama first when the user puts it first, and DuckDuckGo is not asked', async () => {
    const calls = stubEngines();
    const out = await newTool({ engineOrder: ['ollama', 'duckduckgo'] }).run({ queries: ['q'] });
    expect(calls).toStrictEqual(['ollama']);
    expect(out).toContain('Ollama result');
  });

  test('Tavily first, keyless, when the user puts it first: nothing else is asked', async () => {
    const calls = stubEngines();
    const out = await newTool({ engineOrder: ['tavily', 'duckduckgo', 'ollama'] }).run({
      queries: ['q'],
    });
    expect(calls).toStrictEqual(['tavily']);
    expect(out).toContain('Tavily result');
  });

  test('a used-up keyless allowance on Tavily falls through to DuckDuckGo, and says so', async () => {
    const capped = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: {} },
      {},
      {
        status: 429,
        data: { error: { code: 'hourly_cap_reached', message: 'hourly limit' } },
        headers: { 'retry-after': '63' },
        config: {},
      }
    );
    const calls = stubEngines({ tavily: capped });
    const progress = [];
    const out = await newTool(
      {
        engineOrder: ['tavily', 'duckduckgo', 'ollama'],
        disabledEngines: ['keenable', 'marginalia', 'mwmbl', 'freeserp'],
      },
      (m) => progress.push(m)
    ).run({ queries: ['q'] });
    expect(calls).toStrictEqual(['tavily', 'duckduckgo']);
    expect(out).toContain('DDG result');
    expect(progress.join('\n')).toContain('Trying DuckDuckGo next.');
    expect(progress.join('\n')).toContain('resets in about 63 s');
  });

  test('by default a bot check on DuckDuckGo moves on to Tavily', async () => {
    const calls = stubEngines({ ddg: CAPTCHA });
    const out = await newTool().run({ queries: ['q'] });
    expect(calls).toStrictEqual(['duckduckgo', 'tavily']);
    expect(out).toContain('Tavily result');
  });

  test('by default Ollama is asked when DuckDuckGo and Tavily both fail', async () => {
    const calls = stubEngines({ ddg: CAPTCHA, tavily: new Error('down') });
    const out = await newTool({ disabledEngines: ['keenable'] }).run({ queries: ['q'] });
    expect(calls).toStrictEqual(['duckduckgo', 'tavily', 'ollama']);
    expect(out).toContain('Ollama result');
  });

  test('a bot check on DuckDuckGo moves on to Ollama, and says so', async () => {
    const calls = stubEngines({ ddg: CAPTCHA });
    const progress = [];
    const out = await newTool(
      { disabledEngines: ['tavily', 'keenable', 'marginalia', 'mwmbl', 'freeserp'] },
      (m) => progress.push(m)
    ).run({ queries: ['q'] });
    expect(calls).toStrictEqual(['duckduckgo', 'ollama']);
    expect(out).toContain('Ollama result');
    expect(progress.join('\n')).toContain('Trying Ollama web search next.');
    expect(progress.join('\n')).toContain('Ollama web search answered');
  });

  test('a refused Ollama key moves on to DuckDuckGo, and the key is not in the output', async () => {
    const refused = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: { Authorization: `Bearer ${KEY}` } },
      {},
      { status: 401, data: {}, headers: {}, config: {} }
    );
    const calls = stubEngines({ ollama: refused });
    const progress = [];
    const out = await newTool({
      engineOrder: ['ollama', 'duckduckgo'],
      disabledEngines: ['tavily', 'keenable', 'marginalia', 'mwmbl', 'freeserp'],
    }).run({ queries: ['q'] });
    expect(calls).toStrictEqual(['ollama', 'duckduckgo']);
    expect(out).toContain('DDG result');
    expect(out).not.toContain(KEY);
    expect(progress.join('\n')).not.toContain(KEY);
  });

  test('Keenable answering in the chain is used, and nothing after it is asked', async () => {
    const calls = stubEngines();
    const out = await newTool({ engineOrder: ['keenable', 'ollama', 'duckduckgo'] }).run({
      queries: ['q'],
    });
    expect(calls).toStrictEqual(['keenable']);
    expect(out).toContain('Keenable result');
  });

  test('a used-up Keenable allowance falls through to DuckDuckGo, and says so', async () => {
    const capped = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: {} },
      {},
      {
        status: 429,
        data: { error: 'later', message: 'later', code: 'public_rate_limit_hourly' },
        headers: { 'retry-after': '1800' },
        config: {},
      }
    );
    const calls = stubEngines({ keenable: capped });
    const progress = [];
    const out = await newTool(
      {
        engineOrder: ['keenable', 'duckduckgo'],
        disabledEngines: ['tavily', 'ollama', 'marginalia', 'mwmbl', 'freeserp'],
      },
      (m) => progress.push(m)
    ).run({ queries: ['q'] });
    expect(calls).toStrictEqual(['keenable', 'duckduckgo']);
    expect(out).toContain('DDG result');
    expect(progress.join('\n')).toContain('Trying DuckDuckGo next.');
    expect(progress.join('\n')).toContain('resets in about 1800 s');
  });

  test('Marginalia is asked after Ollama, and a saturated public quota falls through to Mwmbl', async () => {
    const saturated = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: { [MARGINALIA_API_KEY_HEADER]: MARGINALIA_PUBLIC_KEY } },
      {},
      { status: 429, data: 'QPM Limit Exceeded', headers: {}, config: {} }
    );
    const calls = stubEngines({ marginalia: saturated });
    const progress = [];
    const out = await newTool(
      { disabledEngines: ['duckduckgo', 'tavily', 'keenable', 'ollama', 'freeserp'] },
      (m) => progress.push(m)
    ).run({ queries: ['q'] });
    expect(calls).toStrictEqual(['marginalia', 'mwmbl']);
    expect(out).toContain('Mwmbl result');
    expect(progress.join('\n')).toContain('Trying Mwmbl next.');
    expect(progress.join('\n')).toContain('shared public quota is exhausted');
    expect(progress.join('\n')).toContain(MARGINALIA_KEY_EMAIL);
  });

  test('Mwmbl is asked when everything before it has failed, and FreeSerp answers last', async () => {
    const noKey = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: {} },
      {},
      { status: 401, data: {}, headers: {}, config: {} }
    );
    const saturated = new axios.AxiosError(
      'Request failed',
      'ERR_BAD_REQUEST',
      { headers: {} },
      {},
      { status: 429, data: 'QPM Limit Exceeded', headers: {}, config: {} }
    );
    const calls = stubEngines({
      ddg: CAPTCHA,
      tavily: new Error('down'),
      keenable: new Error('down'),
      ollama: noKey,
      marginalia: saturated,
      mwmbl: new Error('down'),
    });
    const out = await newTool().run({ queries: ['q'] });
    expect(calls).toStrictEqual([
      'duckduckgo',
      'tavily',
      'keenable',
      'ollama',
      'marginalia',
      'mwmbl',
      'freeserp',
    ]);
    expect(out).toContain('FreeSerp result');
  });

  test('an engine that answers with NO results is an answer: the next engine is not asked', async () => {
    const calls = stubEngines({ ddg: '<html><body>nothing</body></html>' });
    const out = await newTool().run({ queries: ['q'] });
    expect(calls).toStrictEqual(['duckduckgo']);
    expect(out).toContain('results: 0');
  });

  test('a disabled engine is never asked', async () => {
    const calls = stubEngines({ ddg: CAPTCHA });
    await expect(
      newTool({ disabledEngines: ['tavily', 'ollama', 'keenable', 'marginalia', 'mwmbl', 'freeserp'] }).run({
        queries: ['q'],
      })
    ).rejects.toBeInstanceOf(SearchBlockedError);
    expect(calls).toStrictEqual(['duckduckgo']);
  });

  test('Ollama enabled but with no provider: DuckDuckGo’s own error comes through unchanged', async () => {
    const calls = stubEngines({ ddg: CAPTCHA });
    await expect(
      newTool({
        ollamaSearch: undefined,
        disabledEngines: ['tavily', 'keenable', 'marginalia', 'mwmbl', 'freeserp'],
      }).run({ queries: ['q'] })
    ).rejects.toBeInstanceOf(SearchBlockedError);
    expect(calls).toStrictEqual(['duckduckgo']);
  });

  test('when two engines were tried and both failed, the error names each', async () => {
    stubEngines({
      ddg: CAPTCHA,
      ollama: new axios.AxiosError(
        'x',
        'ERR',
        { headers: {} },
        {},
        {
          status: 429,
          data: {},
          headers: {},
          config: {},
        }
      ),
    });
    const err = await newTool({
      disabledEngines: ['tavily', 'keenable', 'marginalia', 'mwmbl', 'freeserp'],
    })
      .run({ queries: ['q'] })
      .catch((err_) => err_);
    expect(err).toBeInstanceOf(SearchEnginesFailedError);
    expect(err.message).toContain('DuckDuckGo:');
    expect(err.message).toContain('Ollama web search:');
    expect(err.message).not.toContain(KEY);
  });

  test('every engine switched off says so, and sends nothing', async () => {
    const calls = stubEngines();
    await expect(
      newTool({
        disabledEngines: ['duckduckgo', 'tavily', 'keenable', 'ollama', 'marginalia', 'mwmbl', 'freeserp'],
      }).run({ queries: ['q'] })
    ).rejects.toThrow(/No search engine is enabled/);
    expect(calls).toStrictEqual([]);
  });

  test('a cancel stops the whole search: the next engine is not asked', async () => {
    const calls = [];
    const controller = new AbortController();
    jest.spyOn(axios, 'post').mockImplementation(async (url) => {
      calls.push(String(url).includes('duckduckgo') ? 'duckduckgo' : 'ollama');
      controller.abort();
      throw new Error('cancelled');
    });
    await expect(newTool().run({ queries: ['q'] }, controller.signal)).rejects.toThrow();
    expect(calls).toStrictEqual(['duckduckgo']);
  });
});