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
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  checkWorkingDirectory,
  formatWorkingDirectoryProblem,
  msysPathToWindows,
  nearestExistingParent,
} from '../src/tools/workingDirectoryCheck.ts';
import { createFakeClock } from './helpers/fakeClock.mjs';

/**
 * A fake machine: `folders` exist, everything else is missing. `overrides`
 * maps a path to a probe (or a function returning a promise) to simulate
 * errors and hangs.
 */
const machine = (platform, folders, files = [], overrides = {}, extra = {}) => ({
  platform,
  homeDir: () => '/home/dev',
  setTimer: (cb, ms) => setTimeout(cb, ms),
  clearTimer: (h) => clearTimeout(h),
  timeoutMs: 5000,
  probe: async (candidate) => {
    if (candidate in overrides) {
      const o = overrides[candidate];
      return typeof o === 'function' ? o() : o;
    }
    return folders.includes(candidate)
      ? { kind: 'folder' }
      : files.includes(candidate)
        ? { kind: 'file' }
        : { kind: 'missing' };
  },
  ...extra,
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
  test('an existing folder is fine, whatever its source', async () => {
    const linux = machine('linux', ['/srv/app']);
    expect(await checkWorkingDirectory('/srv/app', 'saved', undefined, linux)).toBeUndefined();
    expect(await checkWorkingDirectory('/srv/app', 'argument', '/srv/app', linux)).toBeUndefined();
  });

  test('Windows: a Git Bash style argument is explained and the real folder suggested', async () => {
    const win = machine('win32', [String.raw`C:\git\x`]);
    const problem = await checkWorkingDirectory(
      String.raw`C:\c\git\x`,
      'argument',
      '/c/git/x',
      win
    );
    expect(problem.kind).toBe('missing');
    expect(problem.likelyPath).toBe(String.raw`C:\git\x`);
    const text = formatWorkingDirectoryProblem(problem);
    expect(text).toContain('the working directory `C:\\c\\git\\x` does not exist');
    expect(text).toContain('Your `cwd` argument "/c/git/x" resolved to that path.');
    expect(text).toContain('Did you mean `C:\\git\\x`?');
    expect(text).toContain('The shell itself is fine');
  });

  test('Windows: no suggestion when the converted folder does not exist either', async () => {
    const win = machine('win32', []);
    const problem = await checkWorkingDirectory(
      String.raw`C:\c\git\x`,
      'argument',
      '/c/git/x',
      win
    );
    expect(problem.likelyPath).toBeUndefined();
  });

  test('Linux: a path that looks like a drive path is an ordinary path and is never rewritten', async () => {
    const linux = machine('linux', ['/c/git']);
    const problem = await checkWorkingDirectory('/c/git/x', 'argument', '/c/git/x', linux);
    expect(problem.likelyPath).toBeUndefined();
    expect(problem.nearestExisting).toBe('/c/git');
  });

  test('Linux: a path from another system is reported with the nearest existing folder', async () => {
    const linux = machine('linux', ['/home', '/home/dev']);
    const problem = await checkWorkingDirectory('/home/dev/gone/deeper', 'saved', undefined, linux);
    expect(problem.nearestExisting).toBe('/home/dev');
    const text = formatWorkingDirectoryProblem(problem);
    expect(text).toContain('has since been deleted or moved');
    expect(text).toContain('The nearest folder that still exists is `/home/dev`.');
    expect(text).toContain('tell the user that folder is gone');
  });

  test('a file where a folder is expected is named as a file', async () => {
    const linux = machine('linux', ['/srv'], ['/srv/notes.txt']);
    const problem = await checkWorkingDirectory('/srv/notes.txt', 'argument', 'notes.txt', linux);
    expect(problem.kind).toBe('not-a-folder');
    expect(formatWorkingDirectoryProblem(problem)).toContain('is a file, not a folder');
  });
});

describe('nearestExistingParent never suggests a filesystem root', () => {
  test('Linux: only `/` exists', async () => {
    expect(await nearestExistingParent('/gone/deeper', machine('linux', ['/']))).toBeUndefined();
  });

  test('Windows: only the drive root exists', async () => {
    expect(
      await nearestExistingParent(String.raw`C:\gone\deeper`, machine('win32', ['C:\\']))
    ).toBeUndefined();
  });

  test('Windows: climbs past missing folders to an existing one', async () => {
    const win = machine('win32', [String.raw`C:\proj`]);
    expect(await nearestExistingParent(String.raw`C:\proj\app\bin`, win)).toBe(String.raw`C:\proj`);
  });
});

describe('probe errors are not "missing"', () => {
  test.each([
    ['EACCES', 'unreadable'],
    ['EPERM', 'unreadable'],
    ['ELOOP', 'unreadable'],
    ['ENAMETOOLONG', 'unreadable'],
    ['EIO', 'unreadable'],
    ['SOMETHING', 'unreadable'],
  ])('%s is %s', async (code, kind) => {
    const linux = machine('linux', ['/srv'], [], { '/srv/x': { kind: 'unreadable', code } });
    const problem = await checkWorkingDirectory('/srv/x', 'argument', 'x', linux);
    expect(problem.kind).toBe(kind);
    expect(problem.errno).toBe(code);
  });

  test('EACCES is refused without saying the folder is gone', async () => {
    const linux = machine('linux', ['/srv'], [], {
      '/srv/x': { kind: 'unreadable', code: 'EACCES' },
    });
    for (const source of ['argument', 'saved']) {
      const problem = await checkWorkingDirectory('/srv/x', source, 'x', linux);
      const text = formatWorkingDirectoryProblem(problem);
      expect(text).toContain('EACCES');
      expect(text).toContain('/srv/x');
      expect(text).toContain('The shell itself is fine; nothing was started.');
      expect(text).not.toMatch(/does not exist|gone|deleted|moved/);
    }
  });

  test('a hung probe times out once, with a fake clock', async () => {
    const clock = createFakeClock();
    const hang = () => new Promise(() => {});
    const linux = machine(
      'linux',
      ['/srv'],
      [],
      { '/srv/x': hang, '/srv': hang },
      {
        setTimer: (cb, ms) => clock.schedule(cb, ms),
        clearTimer: (h) => clock.cancel(h),
        probe: undefined,
      }
    );
    // Rebuild probe so the deadline race is the real one.
    const base = machine('linux', [], [], { '/srv/x': hang });
    const deps = { ...linux, probe: async (c, d) => Promise.race([base.probe(c), d.expired]) };
    const pending = checkWorkingDirectory('/srv/x', 'saved', undefined, deps);
    await Promise.resolve();
    clock.advance(5000);
    const problem = await pending;
    expect(problem.kind).toBe('timed-out');
    expect(problem.afterMs).toBe(5000);
    expect(clock.pending()).toBe(0);
    const text = formatWorkingDirectoryProblem(problem);
    expect(text).toContain('5 seconds');
    expect(text).not.toMatch(/does not exist|gone|deleted/);
  });

  test('the climb stops at an unreadable parent with no suggestion', async () => {
    const linux = machine('linux', ['/home', '/home/dev'], [], {
      '/home/dev/a': { kind: 'unreadable', code: 'EACCES' },
    });
    expect(await nearestExistingParent('/home/dev/a/b/c', linux)).toBeUndefined();
    const problem = await checkWorkingDirectory('/home/dev/a/b/c', 'saved', undefined, linux);
    expect(problem.kind).toBe('missing');
    expect(problem.nearestExisting).toBeUndefined();
  });
});

describe('a leading ~ in the cwd argument', () => {
  test('is explained, and the home candidate suggested when it exists', async () => {
    const linux = machine('linux', ['/home/dev', '/home/dev/proj']);
    const problem = await checkWorkingDirectory('/work/~/proj', 'argument', '~/proj', linux);
    expect(problem.directory).toBe('/work/~/proj');
    expect(problem.tildeHint).toBe('/home/dev/proj');
    const text = formatWorkingDirectoryProblem(problem);
    expect(text).toContain('`~` is not expanded');
    expect(text).toContain('`/home/dev/proj`');
  });

  test('no hint when the home folder does not exist', async () => {
    const linux = machine('linux', ['/home/dev']);
    const problem = await checkWorkingDirectory('/work/~/proj', 'argument', '~/proj', linux);
    expect(problem.tildeHint).toBeUndefined();
    expect(formatWorkingDirectoryProblem(problem)).not.toContain('not expanded');
  });

  test('a bare ~ suggests the home folder; ~name and saved sources never do', async () => {
    const linux = machine('linux', ['/home/dev']);
    const bare = await checkWorkingDirectory('/w/~', 'argument', '~', linux);
    const named = await checkWorkingDirectory('/w/~bob', 'argument', '~bob', linux);
    const saved = await checkWorkingDirectory('/w/~', 'saved', '~', linux);
    expect(bare.tildeHint).toBe('/home/dev');
    expect(named.tildeHint).toBeUndefined();
    expect(saved.tildeHint).toBeUndefined();
  });
});

describe('real filesystem probes', () => {
  let dir;
  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'locopilot-probe-'));
    writeFileSync(path.join(dir, 'file.txt'), 'x');
    mkdirSync(path.join(dir, 'locked'));
    mkdirSync(path.join(dir, 'locked', 'inner'));
  });
  afterAll(() => {
    try {
      chmodSync(path.join(dir, 'locked'), 0o755);
    } catch {
      // already removed
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test('a path below a file (ENOTDIR) is missing', async () => {
    const problem = await checkWorkingDirectory(path.join(dir, 'file.txt', 'sub'), 'saved');
    expect(problem.kind).toBe('missing');
  });

  const canTestEacces = process.platform !== 'win32' && process.getuid?.() !== 0;
  (canTestEacces ? test : test.skip)(
    'a folder behind chmod 000 is unreadable (EACCES)',
    async () => {
      chmodSync(path.join(dir, 'locked'), 0o000);
      const problem = await checkWorkingDirectory(
        path.join(dir, 'locked', 'inner'),
        'argument',
        'x'
      );
      expect(problem.kind).toBe('unreadable');
      expect(problem.errno).toBe('EACCES');
    }
  );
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
