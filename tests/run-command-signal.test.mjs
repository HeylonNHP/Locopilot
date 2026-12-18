/**
 * run_command: a shell killed by a signal is a failure, never an exit of 0.
 *
 * Node reports `code === null` with a signal name when the shell dies from a
 * signal (an out-of-memory kill, `kill -9 $$`); the tool used to turn the null
 * into 0 and report success. Real bash, POSIX only.
 */
import { beforeAll, describe, expect, jest, test } from '@jest/globals';

import { availableShells } from '../src/tools/shells.ts';

const hasBash = process.platform !== 'win32' && availableShells().some((s) => s.name === 'bash');
const suite = hasBash ? describe : describe.skip;

suite('run_command shell killed by a signal', () => {
  let toolRegistry;
  let enterRequestScope;

  beforeAll(async () => {
    jest.unstable_mockModule('jsdom', () => ({ JSDOM: class {}, VirtualConsole: class {} }));
    ({ toolRegistry } = await import('../src/tools/toolRegistry.ts'));
    ({ enterRequestScope } = await import('../src/tools/impl/runCommandTool.ts'));
  }, 60_000);

  const run = async (args, signal) => {
    enterRequestScope();
    const { content } = await toolRegistry
      .get('run_command')
      .execute({ shell: 'bash', ...args }, undefined, undefined, { yoloMode: true }, signal);
    return content;
  };

  test.each([
    ['kill -9 $$', 'SIGKILL', 137],
    ['kill -TERM $$', 'SIGTERM', 143],
  ])('%s is reported as %s (exit_code %i)', async (command, name, code) => {
    const out = await run({ command: `echo before; ${command}` });
    expect(out).toContain(`terminated by signal ${name}`);
    expect(out).toContain(`exit_code: ${code}`);
    expect(out).toContain('before');
    expect(out).not.toContain('exit_code: 0');
    expect(out).not.toContain('may have stopped early');
    expect(out).not.toContain('do not repeat');
  });

  test('exit 0 is unchanged', async () => {
    const out = await run({ command: 'echo hi; exit 0' });
    expect(out).toContain('hi');
    expect(out).not.toContain('terminated by signal');
  });

  test('exit 3 is still a failed command', async () => {
    const out = await run({ command: 'exit 3' });
    expect(out).toContain('exit_code: 3');
    expect(out).toContain('COMMAND FAILED');
    expect(out).not.toContain('terminated by signal');
  });

  test('an abort is still an abort, not a signal death', async () => {
    const controller = new AbortController();
    const pending = run({ command: 'sleep 30' }, controller.signal);
    setTimeout(() => controller.abort(), 300);
    const out = await pending;
    expect(out).toContain('status: aborted');
    expect(out).not.toContain('terminated by signal');
  }, 20_000);
});
