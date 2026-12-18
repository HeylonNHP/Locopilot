/**
 * run_command: multi-line commands, silent success and PowerShell syntax hints.
 *
 * Windows PowerShell reads the command from stdin one statement at a time, so
 * a here-string or block that is still open when the input ends was silently
 * skipped with exit 0 unless a blank line followed it. The result then looked
 * exactly like a command that succeeded and printed nothing. These cases run
 * real commands in the shells that exist on the machine running the suite, so
 * the POSIX cases cover Linux and the PowerShell cases cover Windows.
 */
import { beforeAll, describe, expect, jest, test } from '@jest/globals';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { availableShells } from '../src/tools/shells.ts';

const has = (name) => availableShells().some((shell) => shell.name === name);
const onWindows = process.platform === 'win32';

describe('run_command multi-line commands and hints', () => {
  let toolRegistry;
  let enterRequestScope;

  beforeAll(async () => {
    jest.unstable_mockModule('jsdom', () => ({ JSDOM: class {}, VirtualConsole: class {} }));
    ({ toolRegistry } = await import('../src/tools/toolRegistry.ts'));
    ({ enterRequestScope } = await import('../src/tools/impl/runCommandTool.ts'));
  }, 60_000);

  const run = async (args) => {
    enterRequestScope();
    const { content } = await toolRegistry
      .get('run_command')
      .execute(args, undefined, undefined, { yoloMode: true });
    return content;
  };

  const powershell = has('powershell') ? test : test.skip;
  const winPowershell = onWindows && has('powershell') ? test : test.skip;
  const posix = has('sh') ? test : test.skip;

  powershell('PowerShell: a single-quoted here-string runs and prints', async () => {
    const out = await run({
      shell: 'powershell',
      command: "$t = @'\nline one\nline two\n'@\nWrite-Output $t",
    });
    expect(out).toContain('line one');
    expect(out).toContain('line two');
    expect(out).toContain('exit_code: 0');
  });

  powershell('PowerShell: a multi-line if and foreach block run and print', async () => {
    const out = await run({
      shell: 'powershell',
      command:
        'if ($true) {\n  Write-Output \'block-ran\'\n}\nforeach ($i in 1..2) {\n  Write-Output "item-$i"\n}',
    });
    expect(out).toContain('block-ran');
    expect(out).toContain('item-2');
  });

  powershell(
    'PowerShell: the working directory is still tracked after a multi-line command',
    async () => {
      const out = await run({
        shell: 'powershell',
        command: "if ($true) {\n  Write-Output 'x'\n}",
      });
      expect(out).not.toContain('could not be confirmed');
    }
  );

  posix('POSIX: a multi-line command still runs and prints', async () => {
    const out = await run({
      shell: 'sh',
      command: 'if true; then\n  echo block-ran\nfi\nfor i in 1 2; do\n  echo item-$i\ndone',
    });
    expect(out).toContain('block-ran');
    expect(out).toContain('item-2');
    expect(out).toContain('exit_code: 0');
    expect(out).not.toContain('could not be confirmed');
  });

  posix('a command that prints nothing and succeeds says so', async () => {
    const out = await run({ shell: 'sh', command: 'true' });
    expect(out).toContain('(no output)');
    expect(out).toContain('exit_code: 0 (the command ran and finished; it printed nothing)');
  });

  posix(
    'a command that ends the shell itself with exit 0 gets a hedged note, not a failure',
    async () => {
      const out = await run({ shell: 'sh', command: 'echo hi; exit 0' });
      expect(out).toContain('hi');
      expect(out).toContain('exit_code: 0');
      expect(out).toContain('could not be confirmed');
      expect(out).not.toContain('COMMAND FAILED');
    }
  );

  winPowershell('Windows PowerShell 5.1: && gets a hint that names the fix', async () => {
    const out = await run({ shell: 'powershell', command: 'echo a && echo b' });
    // Windows PowerShell reports a parse error with exit code 0.
    expect(out).toContain('ParserError');
    expect(out).toContain('hint: this is Windows PowerShell');
    expect(out).toContain('`;`');
  });
});

describe('run_command: output with no trailing newline (POSIX)', () => {
  let toolRegistry;
  let enterRequestScope;
  const posixOnly = !onWindows && has('sh') ? describe : describe.skip;

  beforeAll(async () => {
    jest.unstable_mockModule('jsdom', () => ({ JSDOM: class {}, VirtualConsole: class {} }));
    ({ toolRegistry } = await import('../src/tools/toolRegistry.ts'));
    ({ enterRequestScope } = await import('../src/tools/impl/runCommandTool.ts'));
  }, 60_000);

  const run = async (args) => {
    enterRequestScope();
    const { content } = await toolRegistry
      .get('run_command')
      .execute({ shell: 'sh', ...args }, undefined, undefined, { yoloMode: true });
    return content;
  };

  const suite = !onWindows && has('sh') ? describe : describe.skip;
  suite('marker never glues onto the output', () => {
    test.each([
      ['printf abc', 'abc'],
      ['echo -n abc', 'abc'],
      [String.raw`printf 'a\nb'`, 'b'],
      ["printf ''", null],
      ['echo abc', 'abc'],
    ])('%s', async (command, shown) => {
      const out = await run({ command });
      expect(out).not.toContain('__LOCOPILOT_WORKDIR_');
      expect(out).not.toContain('may have stopped early');
      expect(out).not.toContain('could not be confirmed');
      expect(out).toContain('exit_code: 0');
      if (shown) expect(out).toContain(`stdout:\n`);
      if (shown) expect(out).toContain(shown);
    });

    test('output that already ends in a newline is shown exactly as before', async () => {
      const out = await run({ command: 'echo abc' });
      expect(out).toMatch(/^stdout:\nabc\n/);
    });

    test('the working directory still changes when the output has no newline', async () => {
      const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'locopilot-glue-')));
      try {
        await run({ command: `cd "${dir}"; printf x` });
        const next = await run({ command: 'pwd' });
        expect(next).toContain(dir);
      } finally {
        await run({ command: `cd "${os.tmpdir()}"` });
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('the exit code survives the probe', async () => {
      const out = await run({ command: 'printf x; exit 3' });
      expect(out).toContain('exit_code: 3');
    });
  });
  void posixOnly;
});
