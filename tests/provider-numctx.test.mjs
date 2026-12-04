/**
 * Tests for setting or clearing one provider's own context window
 * (src/services/providerNumCtx.ts, PATCH /api/providers/[id]).
 *
 * No network, no server: the rule is pure. Regression focus (CONFIRMATIONS
 * C-044): a provider's `numCtx` outranks the global one, and the only way to
 * change it was to edit config.json by hand, so typing a number in Settings for
 * such a provider changed nothing.
 */

import { describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { setProviderNumCtx } from '../src/services/providerNumCtx.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (relative) => fs.readFileSync(path.join(here, '..', relative), 'utf8');

const providers = () => [
  {
    id: 'nv',
    name: 'NVIDIA',
    provider: 'openai-compatible',
    baseUrl: 'https://a.test',
    apiKey: 'k1',
    numCtx: 1_000_000,
  },
  { id: 'ol', name: 'Local', provider: 'ollama', baseUrl: 'http://b.test' },
];

describe('setProviderNumCtx', () => {
  test('sets the window on one provider and carries everything else over unchanged', () => {
    const before = providers();
    const result = setProviderNumCtx(before, 'ol', { numCtx: 276_480 });
    expect(result.ok).toBe(true);
    expect(result.provider).toStrictEqual({ ...before[1], numCtx: 276_480 });
    // The other provider, key included, is untouched; the input is not mutated.
    expect(result.providers[0]).toStrictEqual(before[0]);
    expect(before).toStrictEqual(providers());
  });

  test('replaces an existing window', () => {
    const result = setProviderNumCtx(providers(), 'nv', { numCtx: 500_000 });
    expect(result.provider.numCtx).toBe(500_000);
    expect(result.provider.apiKey).toBe('k1');
  });

  test('null removes the own window of the provider, so the global one applies again', () => {
    const result = setProviderNumCtx(providers(), 'nv', { numCtx: null });
    expect(result.ok).toBe(true);
    expect('numCtx' in result.provider).toBe(false);
    expect(result.provider.apiKey).toBe('k1');
  });

  test.each([0, -5, 1.5, '500000', undefined, Number.NaN, Number.POSITIVE_INFINITY, true, {}])(
    'a window that is not a positive whole number is refused (%p)',
    (numCtx) => {
      const result = setProviderNumCtx(providers(), 'nv', { numCtx });
      expect(result).toMatchObject({ ok: false, status: 400 });
    }
  );

  test.each([undefined, null, [], 'x', 5, {}, { model: 'm' }])(
    'a body without a numCtx key is refused, so an empty patch never looks like a save (%p)',
    (body) => {
      expect(setProviderNumCtx(providers(), 'nv', body)).toMatchObject({ ok: false, status: 400 });
    }
  );

  test('an id that names no provider is a 404 that names it', () => {
    const result = setProviderNumCtx(providers(), 'gone', { numCtx: 10 });
    expect(result).toMatchObject({ ok: false, status: 404 });
    expect(result.error).toContain('"gone"');
  });
});

describe('PATCH /api/providers/[id]', () => {
  const route = read('src/app/api/providers/[id]/route.ts');

  test('refuses an unreadable config rather than overwriting it, and never returns the key', () => {
    expect(route).toContain('if (!saved.ok)');
    expect(route).toContain('status: 503');
    expect(route).toContain('toPublicProvider(result.provider)');
  });

  test('writes only the provider list entry it changed', () => {
    expect(route).toContain('saveConfig({ ...config, providers: result.providers })');
  });
});
