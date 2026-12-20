/**
 * When Save refuses a value, the section holding the field opens and the field
 * is focused (src/components/SettingsModal/revealField.ts), and the modal's
 * validation errors point at the right section and field.
 */

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';

import {
  OPEN_SECTIONS_STORAGE_KEY,
  resetOpenSectionsForTests,
} from '../src/components/SettingsModal/openSections.ts';
import { revealSettingsField } from '../src/components/SettingsModal/revealField.ts';

describe('revealSettingsField', () => {
  let store;
  beforeEach(() => {
    store = new Map();
    globalThis.window = {};
    globalThis.localStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => void store.set(k, String(v)),
    };
    resetOpenSectionsForTests();
  });
  afterEach(() => {
    delete globalThis.window;
    delete globalThis.localStorage;
    resetOpenSectionsForTests();
  });

  test('opens the section, then scrolls to and focuses the field', () => {
    const calls = [];
    const field = {
      focus: () => calls.push('focus'),
      scrollIntoView: () => calls.push('scroll'),
    };
    const queued = [];
    revealSettingsField('context', 'f', (fn) => queued.push(fn), {
      getElementById: (id) => (id === 'f' ? field : null),
    });
    expect(JSON.parse(store.get(OPEN_SECTIONS_STORAGE_KEY))).toEqual({ context: true });
    expect(calls).toEqual([]); // not before React has shown the section
    queued[0]();
    expect(calls).toEqual(['scroll', 'focus']);
  });

  test('a missing field is not an error', () => {
    expect(() =>
      revealSettingsField('x', 'nope', (fn) => fn(), { getElementById: () => null })
    ).not.toThrow();
  });
});

describe('the modal wires its validation errors to the section that holds the field', () => {
  const modal = fs.readFileSync('src/components/SettingsModal/SettingsModal.tsx', 'utf8');
  const scss = fs.readFileSync('src/components/SettingsModal/SettingsModal.scss', 'utf8');

  test.each([
    ['context', 'settings-context-size'],
    ['models', 'settings-compaction-model'],
  ])('%s -> #%s exists and is revealed', (section, field) => {
    expect(modal).toContain(`revealSettingsField('${section}', '${field}')`);
    expect(modal).toContain(`id="${field}"`);
    expect(modal).toContain(`<SettingsSection id="${section}"`);
  });

  test('the two-column grid collapses on narrow windows', () => {
    expect(scss).toMatch(/max-width: 560px\)\s*{\s*grid-template-columns: 1fr;/);
  });
});
