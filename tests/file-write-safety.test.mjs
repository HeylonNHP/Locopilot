/**
 * write_file and patch_file do not damage a file: not when the user presses
 * Stop, and not when the file is in an encoding patch_file cannot keep.
 */

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PatchFileTool } from '../src/tools/impl/patchFileTool.ts';
import { WriteFileTool } from '../src/tools/impl/writeFileTool.ts';

let dir;
let file;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'write-safety-'));
  file = path.join(dir, 'f.txt');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const OLD = 'old contents\n';
const BIG = 'x'.repeat(20_000_000);

const attempts = {
  overwrite: (signal) =>
    new WriteFileTool().run({ path: file, content: BIG, mode: 'overwrite' }, signal),
  append: (signal) => new WriteFileTool().run({ path: file, content: BIG, mode: 'append' }, signal),
  patch: (signal) =>
    new PatchFileTool().run({ path: file, patches: [{ old: 'old', new: BIG }] }, signal),
};
const complete = { overwrite: BIG, append: OLD + BIG, patch: `${BIG} contents\n` };

describe.each(Object.keys(attempts))('Stop during %s', (name) => {
  test('leaves a file that was not being written yet as it was', async () => {
    writeFileSync(file, OLD);
    await attempts[name](AbortSignal.abort()).catch(() => {});
    expect(readFileSync(file, 'utf8')).toBe(OLD);
  });

  test.each([0, 1, 5, 20])('after %i ms leaves the old file or the new one', async (delay) => {
    writeFileSync(file, OLD);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), delay);
    await attempts[name](controller.signal).catch(() => {});
    const now = readFileSync(file, 'utf8');
    expect(now === OLD || now === complete[name]).toBe(true);
  });
});

test('create writes nothing once stopped', async () => {
  await new WriteFileTool().run({ path: file, content: 'x', mode: 'create' }, AbortSignal.abort());
  expect(existsSync(file)).toBe(false);
});

describe('patch_file and encodings', () => {
  const patch = () =>
    new PatchFileTool().run({ path: file, patches: [{ old: 'keep', new: 'kept' }] });

  test.each([
    ['Latin-1', Buffer.from('café\nkeep\n', 'latin1')],
    ['UTF-16 with a BOM', Buffer.from('\uFEFFkeep\n', 'utf16le')],
  ])('refuses a %s file and leaves it byte for byte', async (_name, bytes) => {
    writeFileSync(file, bytes);
    expect(await patch()).toContain('not valid UTF-8');
    expect(readFileSync(file).equals(bytes)).toBe(true);
  });

  test('keeps a UTF-8 byte order mark and accented text', async () => {
    writeFileSync(file, '\uFEFFcafé 🎉\nkeep\n');
    await patch();
    expect(readFileSync(file, 'utf8')).toBe('\uFEFFcafé 🎉\nkept\n');
  });
});
