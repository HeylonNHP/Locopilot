/**
 * The Settings list of search engines (src/components/SettingsModal/SearchEngineOrder.tsx),
 * rendered to static HTML: the order on screen, the buttons at each end, the
 * warnings. Clicking is not simulated; the reordering rule itself is
 * `moveEngine` (tests/web-search-engines.test.mjs).
 */

import { describe, expect, test } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import SearchEngineOrder from '../src/components/SettingsModal/SearchEngineOrder.tsx';

const OLLAMA_CLOUD = {
  id: 'c',
  name: 'Ollama Cloud',
  provider: 'ollama',
  baseUrl: 'https://ollama.com',
};
const LOCAL = { id: 'l', name: 'Local', provider: 'ollama', baseUrl: 'http://localhost:11434' };

function render(props) {
  return renderToStaticMarkup(
    createElement(SearchEngineOrder, { onChange: () => {}, providers: [], disabled: [], ...props })
  );
}

describe('SearchEngineOrder', () => {
  test('lists the engines in the given order, numbered', () => {
    const html = render({ order: ['ollama', 'duckduckgo'], providers: [OLLAMA_CLOUD] });
    expect(html.indexOf('1. Ollama web search')).toBeGreaterThan(-1);
    expect(html.indexOf('2. DuckDuckGo')).toBeGreaterThan(html.indexOf('1. Ollama web search'));
  });

  test('the first row cannot move up and the last cannot move down', () => {
    const html = render({ order: ['duckduckgo', 'ollama'], providers: [OLLAMA_CLOUD] });
    expect(html).toMatch(
      /disabled=""[^>]*aria-label="Move DuckDuckGo earlier"|aria-label="Move DuckDuckGo earlier"[^>]*disabled=""/
    );
    expect(html).toMatch(
      /disabled=""[^>]*aria-label="Move Ollama web search later"|aria-label="Move Ollama web search later"[^>]*disabled=""/
    );
    expect(html).not.toMatch(/aria-label="Move Ollama web search earlier"[^>]*disabled/);
  });

  test('a disabled engine shows unchecked', () => {
    const html = render({
      order: ['duckduckgo', 'ollama'],
      disabled: ['duckduckgo'],
      providers: [OLLAMA_CLOUD],
    });
    expect(html).toMatch(
      /id="search-engine-ollama"[^>]*checked=""|checked=""[^>]*id="search-engine-ollama"/
    );
    expect(html).not.toMatch(
      /id="search-engine-duckduckgo"[^>]*checked=""|checked=""[^>]*id="search-engine-duckduckgo"/
    );
  });

  test('Ollama switched on with no ollama.com provider warns that it will be skipped', () => {
    expect(render({ order: ['duckduckgo', 'ollama'], providers: [LOCAL] })).toContain(
      'will be skipped until you add one'
    );
    expect(render({ order: ['duckduckgo', 'ollama'], providers: [OLLAMA_CLOUD] })).not.toContain(
      'will be skipped'
    );
    // Switched off: nothing to warn about.
    expect(
      render({ order: ['duckduckgo', 'ollama'], disabled: ['ollama'], providers: [LOCAL] })
    ).not.toContain('will be skipped');
  });

  test('every engine off says web search will fail', () => {
    expect(
      render({ order: ['duckduckgo', 'ollama'], disabled: ['duckduckgo', 'ollama'] })
    ).toContain('web search will fail');
  });
});
