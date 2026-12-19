/**
 * A sub-agent the user stops is reported as STOPPED, never as a failure and
 * never as a finished report.
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

import { enterScratchCwd, startFakeOllama } from './helpers/fakeOllama.mjs';

const scratch = enterScratchCwd('locopilot-subagent-stopped');
const { SubAgentTool, formatCombinedResults, formatAgentStopped } =
  await import('../src/tools/impl/subAgentTool.ts');

describe('formatCombinedResults — stopped agents', () => {
  const run = formatCombinedResults(
    [
      { id: 'done', content: 'report' },
      { id: 'cut', content: '', stopped: true },
    ],
    true,
    ['later']
  );

  test('a stopped agent gets the stopped notice and no failure banner', () => {
    expect(run).toContain(formatAgentStopped('cut'));
    expect(run).not.toMatch(/returned NO summary/);
  });

  test('agents that never started are named', () => {
    expect(run).toMatch(/interrupted by user\. Not started: "later"/);
  });
});

describe('a run stopped during a model call', () => {
  let fake;
  const controller = new AbortController();

  beforeAll(async () => {
    fake = await startFakeOllama(() => {
      controller.abort();
      return { text: 'partial thoughts' };
    });
  });

  afterAll(async () => {
    await fake.close();
    scratch.leave();
  });

  test('reports the agent as stopped, not failed', async () => {
    const result = await new SubAgentTool().execute(
      {
        agents: [
          { id: 'a', prompt: 'go' },
          { id: 'b', prompt: 'go' },
        ],
      },
      undefined,
      undefined,
      {
        subAgent: {
          provider: 'ollama',
          baseUrl: fake.baseUrl,
          model: 'fake',
          numCtx: 32768,
          compactionModel: 'fake',
          tools: [
            {
              type: 'function',
              function: { name: 'read_file', description: 'read', parameters: { type: 'object' } },
            },
          ],
        },
      },
      controller.signal
    );
    expect(result.content).toContain(formatAgentStopped('a'));
    expect(result.content).not.toMatch(/returned NO summary/);
    expect(result.content).not.toContain('partial thoughts');
    expect(result.content).toMatch(/Not started: "b"/);
  });
});
