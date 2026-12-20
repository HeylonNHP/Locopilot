/**
 * The remembered open/closed state of the Settings sections
 * (src/components/SettingsModal/openSections.ts): the parser's tolerance of bad
 * payloads, what is written to storage, and the id-keyed SettingsSection.
 */

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  OPEN_SECTIONS_STORAGE_KEY,
  parseOpenSections,
  resetOpenSectionsForTests,
  setSectionOpen,
} from '../src/components/SettingsModal/openSections.ts';
import SettingsSection from '../src/components/SettingsModal/SettingsSection.tsx';

function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => void data.set(k, String(v)),
  };
}

describe('parseOpenSections', () => {
  test.each([
    [null, {}],
    ['', {}],
    ['not json', {}],
    ['[1,2]', {}],
    ['"x"', {}],
    ['null', {}],
    ['{"a":true,"b":false}', { a: true, b: false }],
    ['{"a":true,"b":"yes","c":1}', { a: true }],
  ])('%j -> %j', (raw, expected) => {
    expect(parseOpenSections(raw)).toEqual(expected);
  });
});

describe('the store', () => {
  let storage;
  beforeEach(() => {
    storage = fakeStorage();
    globalThis.window = {};
    globalThis.localStorage = storage;
    resetOpenSectionsForTests();
  });
  afterEach(() => {
    delete globalThis.window;
    delete globalThis.localStorage;
    resetOpenSectionsForTests();
  });

  test('writes only what the user changed, under the documented key', () => {
    setSectionOpen('advanced', true);
    setSectionOpen('models', false);
    expect(JSON.parse(storage.data.get(OPEN_SECTIONS_STORAGE_KEY))).toEqual({
      advanced: true,
      models: false,
    });
  });

  test('a choice made before a reload is read back, bad entries dropped', () => {
    storage.data.set(OPEN_SECTIONS_STORAGE_KEY, '{"context":true,"x":"no"}');
    setSectionOpen('safety', true);
    expect(JSON.parse(storage.data.get(OPEN_SECTIONS_STORAGE_KEY))).toEqual({
      context: true,
      safety: true,
    });
  });

  test('a storage that throws does not break the toggle', () => {
    globalThis.localStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(() => setSectionOpen('a', true)).not.toThrow();
  });
});

describe('SettingsSection with an id', () => {
  const render = (props) =>
    renderToStaticMarkup(createElement(SettingsSection, { title: 'T', ...props }, 'body'));

  test('follows defaultOpen until the user has chosen', () => {
    expect(render({ id: 'models', defaultOpen: true })).toContain('aria-expanded="true"');
    expect(render({ id: 'context' })).toContain('aria-expanded="false"');
  });
});
