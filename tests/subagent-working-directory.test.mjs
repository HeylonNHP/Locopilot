/**
 * A sub-agent starts in the directory the parent is in, is told which, and
 * cannot move the parent.
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { enterScratchCwd, startFakeOllama } from './helpers/fakeOllama.mjs';

const scratch = enterScratchCwd('locopilot-subagent-cwd');
const { SubAgentTool } = await import('../src/tools/impl/subAgentTool.ts');
const { getAgentWorkingDirectory, setAgentWorkingDirectory, WorkingDirectoryScope } =
  await import('../src/tools/workingDirectory.ts');

const project = path.join(realpathSync(scratch.dir), 'project');
const parentScope = new WorkingDirectoryScope();
let fake;

beforeAll(async () => {
  mkdirSync(project);
  writeFileSync(path.join(project, 'notes.txt'), 'found in the project');
  setAgentWorkingDirectory(parentScope, project);
  fake = await startFakeOllama(({ index }) =>
    index === 1
      ? {
          toolCalls: [
            { id: '1', function: { name: 'read_file', arguments: { path: 'notes.txt' } } },
          ],
        }
      : { text: 'done' }
  );
});

afterAll(async () => {
  await fake.close();
  scratch.leave();
});

describe('a sub-agent started while the parent is in a project folder', () => {
  test('is told the folder and resolves relative paths from it', async () => {
    await new SubAgentTool().execute(
      { agents: [{ id: 'a', prompt: 'go' }] },
      undefined,
      undefined,
      {
        workingDirectoryScope: parentScope,
        subAgent: {
          provider: 'ollama',
          baseUrl: fake.baseUrl,
          model: 'fake',
          numCtx: 32768,
          compactionModel: 'fake',
          tools: [
            {
              type: 'function',
              function: {
                name: 'read_file',
                description: 'read',
                parameters: { type: 'object', properties: {} },
              },
            },
          ],
        },
      }
    );
    const messages = fake.requests.at(-1).body.messages;
    expect(messages.find((m) => m.role === 'user').content).toContain(
      `Working directory at start (relative paths and commands begin here): ${project}\n`
    );
    expect(messages.find((m) => m.role === 'tool').content).toContain('found in the project');
    expect(getAgentWorkingDirectory(parentScope)).toBe(project);
  });
});
