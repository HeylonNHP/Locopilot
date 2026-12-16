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
