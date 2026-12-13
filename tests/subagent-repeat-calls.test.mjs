/**
 * A sub-agent may repeat a tool call once the answer could be different, and
 * is refused when nothing could have changed it.
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { enterScratchCwd, startFakeOllama } from './helpers/fakeOllama.mjs';

const scratch = enterScratchCwd('locopilot-repeat-calls');
const { RepeatCallGuard } = await import('../src/services/repeatCallGuard.ts');
const { SubAgentTool } = await import('../src/tools/impl/subAgentTool.ts');

afterAll(() => scratch.leave());

describe('RepeatCallGuard', () => {
  const read = ['read_file', { path: 'a' }];

  test('refuses an identical read when nothing happened in between', () => {
    const guard = new RepeatCallGuard();
    expect(guard.refuses(...read)).toBe(false);
    expect(guard.refuses('read_file', { path: 'b' })).toBe(false);
    expect(guard.refuses(...read)).toBe(true);
  });

  test.each(['write_file', 'patch_file', 'run_command', 'mcp__server__tool'])(
    'allows the read again after %s',
    (tool) => {
      const guard = new RepeatCallGuard();
      guard.refuses(...read);
      guard.refuses(tool, {});
      expect(guard.refuses(...read)).toBe(false);
    }
  );

  test('refuses the same command twice in a row, and allows it after a change', () => {
    const guard = new RepeatCallGuard();
    const run = ['run_command', { command: 'npm test' }];
    expect(guard.refuses(...run)).toBe(false);
    expect(guard.refuses(...run)).toBe(true);
    guard.refuses('patch_file', { path: 'a' });
    expect(guard.refuses(...run)).toBe(false);
  });

  test('never refuses a status check, and allows a re-read after one', () => {
    const guard = new RepeatCallGuard();
    guard.refuses(...read);
    for (let i = 0; i < 3; i += 1) {
      expect(guard.refuses('check_process_output', { process_id: 1 })).toBe(false);
    }
    expect(guard.refuses(...read)).toBe(false);
  });
});

describe('a running sub-agent', () => {
  const file = path.join(scratch.dir, 'notes.txt');
  const call = (id, name, args) => ({ id, function: { name, arguments: args } });
  const script = [
    call('1', 'read_file', { path: file }),
    call('2', 'read_file', { path: file }),
    call('3', 'write_file', { path: file, content: 'after the edit' }),
    call('4', 'read_file', { path: file }),
  ];
  let fake;

  beforeAll(async () => {
    writeFileSync(file, 'before the edit');
    fake = await startFakeOllama(({ index }) =>
      script[index - 1] ? { toolCalls: [script[index - 1]] } : { text: 'done' }
    );
  });

  afterAll(() => fake.close());

  test('is refused an idle repeat and gets the new content after a write', async () => {
    const tool = (name) => ({
      type: 'function',
      function: { name, description: name, parameters: { type: 'object', properties: {} } },
    });
    await new SubAgentTool().execute(
      { agents: [{ id: 'a', prompt: 'go' }] },
      undefined,
      undefined,
      {
        subAgent: {
          provider: 'ollama',
          baseUrl: fake.baseUrl,
          model: 'fake',
          numCtx: 32768,
          compactionModel: 'fake',
          tools: [tool('read_file'), tool('write_file')],
        },
      }
    );
    const results = fake.requests.at(-1).body.messages.filter((m) => m.role === 'tool');
    expect(results).toHaveLength(4);
    expect(results[0].content).toContain('before the edit');
    expect(results[1].content).toContain('nothing since could have changed');
    expect(results[3].content).toContain('after the edit');
  });
});
