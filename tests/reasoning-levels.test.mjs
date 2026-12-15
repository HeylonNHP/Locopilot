/**
 * Level discovery: the parsers for each provider's shape, what the dropdowns
 * offer, and GET /api/models attaching the levels to each model, driven
 * in-process against a fake provider server.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  displayedEffort,
  levelsFromLlamaCppCaps,
  levelsFromOllamaThinking,
  levelsFromOpenRouterReasoning,
  reasoningEffortOptions,
} from '../src/services/reasoningLevels.ts';

const values = (options) => options.map((o) => o.value);
const ALL = ['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

describe('parsers', () => {
  test.each([
    ['levels only', ['low', 'medium', 'high'], ['low', 'medium', 'high'], false],
    ['on/off and levels', [false, true, 'low', 'max'], ['low', 'max'], true],
  ])('Ollama: %s', (_name, published, efforts, canDisable) => {
    expect(levelsFromOllamaThinking({ values: published })).toEqual({ efforts, canDisable });
  });

  test('llama.cpp: the list, with `none` kept', () => {
    expect(levelsFromLlamaCppCaps({ reasoning_effort_levels: ['low', 'high', 'xhigh'] })).toEqual({
      efforts: ['low', 'high', 'xhigh'],
      canDisable: true,
    });
  });

  test.each([
    ['mandatory', { mandatory: true, supported_efforts: ['max', 'high', 'low'] }, false],
    ['optional', { mandatory: false, supported_efforts: ['high', 'low', 'none'] }, true],
  ])('OpenRouter: %s', (_name, reasoning, canDisable) => {
    expect(levelsFromOpenRouterReasoning(reasoning).canDisable).toBe(canDisable);
    expect(levelsFromOpenRouterReasoning(reasoning).efforts).not.toContain('none');
  });

  test.each([
    ['nothing', undefined],
    ['null', null],
    ['an empty object', {}],
    ['only mandatory', { mandatory: true }],
    ['empty lists', { values: [], reasoning_effort_levels: [], supported_efforts: [] }],
    ['on/off only', { values: [false, true], supported_efforts: ['none'] }],
    ['on only', { values: [true] }],
  ])('%s is no list', (_name, raw) => {
    expect(levelsFromOllamaThinking(raw)).toBeUndefined();
    expect(levelsFromLlamaCppCaps(raw)).toBeUndefined();
    expect(levelsFromOpenRouterReasoning(raw)).toBeUndefined();
  });
});

describe('dropdown options', () => {
  test('with no list, the full list; Ollama without XHigh', () => {
    const open = { levels: undefined, selected: 'off' };
    expect(values(reasoningEffortOptions({ ...open, provider: 'openai-compatible' }))).toEqual(ALL);
    expect(values(reasoningEffortOptions({ ...open, provider: 'ollama' }))).toEqual(
      ALL.filter((v) => v !== 'xhigh')
    );
  });

  test('with a list, what the model takes, in canonical order', () => {
    const options = reasoningEffortOptions({
      levels: { efforts: ['xhigh', 'low'], canDisable: false },
      provider: 'ollama',
      selected: 'low',
    });
    expect(values(options)).toEqual(['default', 'low', 'xhigh']);
  });

  test('a model that cannot switch reasoning off marks a saved Off', () => {
    const options = reasoningEffortOptions({
      levels: { efforts: ['low'], canDisable: false },
      provider: 'ollama',
      selected: 'off',
    });
    expect(options[0]).toEqual({ value: 'default', label: 'Model default' });
    expect(options[1]).toEqual({ value: 'off', label: 'Off (not supported by this model)' });
  });

  test('Model default is offered first, even when the list leaves out everything else', () => {
    const options = reasoningEffortOptions({
      levels: { efforts: ['high'], canDisable: false },
      provider: 'openai-compatible',
      selected: 'high',
    });
    expect(options[0]).toEqual({ value: 'default', label: 'Model default' });
  });

  test('a saved None is shown as Off, which is the only way to switch off', () => {
    const options = reasoningEffortOptions({
      levels: undefined,
      provider: 'openai-compatible',
      selected: 'none',
    });
    expect(values(options)).not.toContain('none');
    expect(displayedEffort('none')).toBe('off');
  });

  test('a saved level the model does not take stays selectable and says so', () => {
    const options = reasoningEffortOptions({
      levels: { efforts: ['low', 'high'], canDisable: true },
      provider: 'openai-compatible',
      selected: 'medium',
    });
    expect(values(options)).toEqual(['default', 'off', 'low', 'medium', 'high']);
    expect(options.find((o) => o.value === 'medium').label).toBe(
      'Medium (not supported by this model)'
    );
  });
});

describe('GET /api/models', () => {
  let home;
  let server;
  let baseUrl;
  let GET;
  let peekReasoningLevels;
  let requests;
  let propsStatus;
  let showStatus;

  const llama = (id, status) => ({ id, owned_by: 'llamacpp', status: { value: status } });

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        requests.push(req.url);
        const url = new URL(req.url, 'http://x');
        const send = (status, payload) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (url.pathname === '/api/tags') return send(200, { models: [{ name: 'cloud' }] });
        if (url.pathname === '/api/show') {
          return send(showStatus, {
            capabilities: ['thinking'],
            thinking: { values: ['low', 'high'] },
          });
        }
        if (url.pathname === '/v1/models') {
          return send(200, {
            data: [
              llama('loaded', 'loaded'),
              llama('idle', 'unloaded'),
              { id: 'router', reasoning: { supported_efforts: ['high'], mandatory: true } },
              { id: 'plain', owned_by: 'someone' },
            ],
          });
        }
        if (url.pathname === '/props') {
          return send(propsStatus, {
            chat_template_caps: { reasoning_effort_levels: ['low', 'xhigh'] },
          });
        }
        return send(404, {});
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    home = mkdtempSync(path.join(os.tmpdir(), 'locopilot-levels-'));
    writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        providers: [
          { id: 'o', name: 'O', provider: 'ollama', baseUrl },
          { id: 'c', name: 'C', provider: 'openai-compatible', baseUrl },
        ],
      })
    );
    // CONFIG_PATH is read from the working directory when the module loads.
    jest.spyOn(process, 'cwd').mockReturnValue(home);
    ({ GET } = await import('../src/app/api/models/route.ts'));
    ({ peekReasoningLevels } = await import('../src/services/reasoningLevelsDiscovery.ts'));
  });

  beforeEach(() => {
    requests = [];
    propsStatus = 200;
    showStatus = 200;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await new Promise((resolve) => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });

  const levelsByName = async () => {
    const response = await GET();
    const { models } = await response.json();
    return Object.fromEntries(models.map((m) => [m.name, m.reasoningLevels]));
  };

  test('attaches each published list and leaves the rest without one', async () => {
    expect(await levelsByName()).toEqual({
      cloud: { efforts: ['low', 'high'], canDisable: false },
      loaded: { efforts: ['low', 'xhigh'], canDisable: true },
      idle: undefined,
      router: { efforts: ['high'], canDisable: false },
      plain: undefined,
    });
    expect(peekReasoningLevels(baseUrl, 'openai-compatible', 'loaded')).toBeDefined();
  });

  test('asks llama.cpp only about the loaded model, and never to load it', async () => {
    await levelsByName();
    const props = requests.filter((url) => url.startsWith('/props'));
    expect(props).toEqual(['/props?model=loaded&autoload=false']);
  });

  test('a failed request leaves the list the model had', async () => {
    await levelsByName();
    propsStatus = 500;
    showStatus = 500;
    const after = await levelsByName();
    expect(after.loaded).toEqual({ efforts: ['low', 'xhigh'], canDisable: true });
    expect(after.cloud).toEqual({ efforts: ['low', 'high'], canDisable: false });
  });
});
