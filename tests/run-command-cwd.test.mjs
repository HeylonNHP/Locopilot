/**
 * run_command checks that its working directory exists BEFORE it starts a shell.
 *
 * Node reports a missing `cwd` as `spawn <shell> ENOENT`, the same error as a
 * missing program, and a model that read it as "the terminal is broken" retried
 * it 228 times in one conversation. The checks are described with a fake
 * machine so the Windows and Linux rules are both covered wherever the suite
 * runs; the end-to-end cases then run real commands in real temporary folders.
 */
import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  checkWorkingDirectory,
  formatWorkingDirectoryProblem,
  msysPathToWindows,
  nearestExistingParent,
} from '../src/tools/workingDirectoryCheck.ts';

/** A fake machine: `folders` exist, everything else is missing. */
const machine = (platform, folders, files = []) => ({
  platform,
  kindOf: (candidate) =>
    folders.includes(candidate) ? 'folder' : files.includes(candidate) ? 'file' : 'missing',
});

describe('msysPathToWindows', () => {
  test.each([
    ['/c/git/x', String.raw`C:\git\x`],
    ['/D/work', String.raw`D:\work`],
    ['/c', 'C:\\'],
    ['/c/', 'C:\\'],
  ])('%s becomes %s', (raw, expected) => {
    expect(msysPathToWindows(raw)).toBe(expected);
  });

  test.each(['/home/assistant', '/cc/x', String.raw`C:\x`, 'relative/x'])(
    '%s is not a drive path',
    (raw) => {
      expect(msysPathToWindows(raw)).toBeNull();
    }
  );
});

describe('checkWorkingDirectory', () => {
  test('an existing folder is fine, whatever its source', () => {
    const linux = machine('linux', ['/srv/app']);
    expect(checkWorkingDirectory('/srv/app', 'saved', undefined, linux)).toBeUndefined();
    expect(checkWorkingDirectory('/srv/app', 'argument', '/srv/app', linux)).toBeUndefined();
  });

  test('Windows: a Git Bash style argument is explained and the real folder suggested', () => {
    const win = machine('win32', [String.raw`C:\git\x`]);
    const problem = checkWorkingDirectory(String.raw`C:\c\git\x`, 'argument', '/c/git/x', win);
    expect(problem.kind).toBe('missing');
    expect(problem.likelyPath).toBe(String.raw`C:\git\x`);
    const text = formatWorkingDirectoryProblem(problem);
    expect(text).toContain('the working directory `C:\\c\\git\\x` does not exist');
    expect(text).toContain('Your `cwd` argument "/c/git/x" resolved to that path.');
    expect(text).toContain('Did you mean `C:\\git\\x`?');
    expect(text).toContain('The shell itself is fine');
  });

  test('Windows: no suggestion when the converted folder does not exist either', () => {
    const win = machine('win32', []);
    const problem = checkWorkingDirectory(String.raw`C:\c\git\x`, 'argument', '/c/git/x', win);
    expect(problem.likelyPath).toBeUndefined();
  });

  test('Linux: a path that looks like a drive path is an ordinary path and is never rewritten', () => {
    const linux = machine('linux', ['/c/git']);
    const problem = checkWorkingDirectory('/c/git/x', 'argument', '/c/git/x', linux);
    expect(problem.likelyPath).toBeUndefined();
    expect(problem.nearestExisting).toBe('/c/git');
  });

  test('Linux: a path from another system is reported with the nearest existing folder', () => {
    const linux = machine('linux', ['/home', '/home/dev']);
    const problem = checkWorkingDirectory('/home/dev/gone/deeper', 'saved', undefined, linux);
    expect(problem.nearestExisting).toBe('/home/dev');
    const text = formatWorkingDirectoryProblem(problem);
    expect(text).toContain('has since been deleted or moved');
    expect(text).toContain('The nearest folder that still exists is `/home/dev`.');
    expect(text).toContain('tell the user that folder is gone');
  });

  test('a file where a folder is expected is named as a file', () => {
    const linux = machine('linux', ['/srv'], ['/srv/notes.txt']);
    const problem = checkWorkingDirectory('/srv/notes.txt', 'argument', 'notes.txt', linux);
    expect(problem.kind).toBe('not-a-folder');
    expect(formatWorkingDirectoryProblem(problem)).toContain('is a file, not a folder');
  });
});

describe('nearestExistingParent never suggests a filesystem root', () => {
  test('Linux: only `/` exists', () => {
    expect(nearestExistingParent('/gone/deeper', machine('linux', ['/']))).toBeUndefined();
  });

  test('Windows: only the drive root exists', () => {
    expect(
      nearestExistingParent(String.raw`C:\gone\deeper`, machine('win32', ['C:\\']))
    ).toBeUndefined();
  });

  test('Windows: climbs past missing folders to an existing one', () => {
    const win = machine('win32', [String.raw`C:\proj`]);
    expect(nearestExistingParent(String.raw`C:\proj\app\bin`, win)).toBe(String.raw`C:\proj`);
  });
});

describe('run_command end to end', () => {
  let toolRegistry;
  let enterRequestScope;
  let base;

  beforeAll(async () => {
    jest.unstable_mockModule('jsdom', () => ({ JSDOM: class {}, VirtualConsole: class {} }));
    ({ toolRegistry } = await import('../src/tools/toolRegistry.ts'));
    ({ enterRequestScope } = await import('../src/tools/impl/runCommandTool.ts'));
    base = mkdtempSync(path.join(os.tmpdir(), 'locopilot-cwd-'));
  }, 60_000);

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const run = (args) => {
    enterRequestScope();
    return toolRegistry.get('run_command').execute(args, undefined, undefined, { yoloMode: true });
  };

  test('a cwd argument that does not exist is refused, and nothing is started', async () => {
    const missing = path.join(base, 'no-such-folder');
    const { content } = await run({ command: 'echo should-not-run', cwd: missing });
    expect(content).toContain('Command not run:');
    expect(content).toContain(missing);
    expect(content).toContain('The shell itself is fine');
    expect(content).not.toContain('should-not-run\n');
    expect(content).not.toContain('Spawn error');
    expect(content).not.toContain('exit_code');
  });

  test('a cwd argument that is a file is refused', async () => {
    const file = path.join(base, 'a-file.txt');
    writeFileSync(file, 'x');
    const { content } = await run({ command: 'echo should-not-run', cwd: file });
    expect(content).toContain('is a file, not a folder');
  });

  test('a saved folder that was deleted is refused; a valid cwd then recovers the conversation', async () => {
    const work = path.join(base, 'work');
    mkdirSync(work);
    const entered = await run({ command: `cd "${work}"` });
    expect(entered.content).toContain('exit_code: 0');

    rmSync(work, { recursive: true, force: true });
    const refused = await run({ command: 'echo should-not-run' });
    expect(refused.content).toContain('Command not run:');
    expect(refused.content).toContain('has since been deleted or moved');
    expect(refused.content).not.toContain('Spawn error');

    const recovered = await run({ command: 'echo recovered-ok', cwd: base });
    expect(recovered.content).toContain('recovered-ok');
    expect(recovered.content).toContain('exit_code: 0');

    // The folder the recovered command ended in is now the saved one.
    const next = await run({ command: 'echo still-ok' });
    expect(next.content).toContain('still-ok');
  });
});
