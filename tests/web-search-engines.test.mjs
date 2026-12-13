/**
 * Search engines and their order: the catalogue rules
 * (src/services/searchEngineCatalog.ts), Ollama's web search
 * (src/tools/web/ollamaSearch.ts), the fall-through between engines in
 * `WebSearchTool` (src/tools/impl/webSearchTool.ts). The config route that saves
 * the order is in tests/web-search-engines-config.test.mjs.
 *
 * No network: `axios.post` is stubbed. The API key in these tests is a dummy.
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
  const ALL = ['duckduckgo', 'tavily', 'ollama'];

  test('no stored list gives the default order: DuckDuckGo, Tavily, Ollama', () => {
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
      ['ollama', 'duckduckgo', 'tavily'],
    ],
    [
      ['ollama', 'bogus', 'ollama', 'duckduckgo'],
      ['ollama', 'duckduckgo', 'tavily'],
    ],
    [['ollama'], ['ollama', 'duckduckgo', 'tavily']],
    [[], ALL],
  ])('a stored order %j is kept and missing engines are placed: %j', (stored, expected) => {
    expect(normaliseEngineOrder(stored)).toStrictEqual(expected);
  });

  test('disabled engines are left out of the engines to try, the order is kept', () => {
    expect(activeSearchEngines(['ollama', 'duckduckgo'], ['duckduckgo'])).toStrictEqual([
      'ollama',
      'tavily',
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

describe('WebSearchTool tries the engines in the user’s order', () => {
  const CAPTCHA = '<html><body><form id="challenge-form"></form></body></html>';
  const DDG_PAGE =
    '<div class="result"><a class="result__a" href="https://ddg.test/r">DDG result</a></div>';
  const OLLAMA_RESULTS = [
    { title: 'Ollama result', url: 'https://ollama-hit.test/r', content: 's' },
  ];
  const TAVILY_RESULTS = [
    { title: 'Tavily result', url: 'https://tavily-hit.test/r', content: 's' },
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

  /** Stub axios.post by address; `calls` records which engine was reached. */
  function stubEngines({ ddg = DDG_PAGE, ollama = OLLAMA_RESULTS, tavily = TAVILY_RESULTS } = {}) {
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
      calls.push('ollama');
      if (ollama instanceof Error) throw ollama;
      return { data: { results: ollama } };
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
    const out = await newTool({ engineOrder: ['tavily', 'duckduckgo', 'ollama'] }, (m) =>
      progress.push(m)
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
    const out = await newTool().run({ queries: ['q'] });
    expect(calls).toStrictEqual(['duckduckgo', 'tavily', 'ollama']);
    expect(out).toContain('Ollama result');
  });

  test('a bot check on DuckDuckGo moves on to Ollama, and says so', async () => {
    const calls = stubEngines({ ddg: CAPTCHA });
    const progress = [];
    const out = await newTool({ disabledEngines: ['tavily'] }, (m) => progress.push(m)).run({
      queries: ['q'],
    });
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
    const out = await newTool({ engineOrder: ['ollama', 'duckduckgo'] }, (m) =>
      progress.push(m)
    ).run({ queries: ['q'] });
    expect(calls).toStrictEqual(['ollama', 'duckduckgo']);
    expect(out).toContain('DDG result');
    expect(out).not.toContain(KEY);
    expect(progress.join('\n')).not.toContain(KEY);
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
      newTool({ disabledEngines: ['tavily', 'ollama'] }).run({ queries: ['q'] })
    ).rejects.toBeInstanceOf(SearchBlockedError);
    expect(calls).toStrictEqual(['duckduckgo']);
  });

  test('Ollama enabled but with no provider: DuckDuckGo’s own error comes through unchanged', async () => {
    const calls = stubEngines({ ddg: CAPTCHA });
    await expect(
      newTool({ ollamaSearch: undefined, disabledEngines: ['tavily'] }).run({ queries: ['q'] })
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
    const err = await newTool({ disabledEngines: ['tavily'] })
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
      newTool({ disabledEngines: ['duckduckgo', 'tavily', 'ollama'] }).run({ queries: ['q'] })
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
