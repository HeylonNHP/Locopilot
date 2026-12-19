/**
 * The model is told what a sub-agent brief should contain, once in the tool
 * schema and once in the system prompt.
 */

import { describe, expect, test } from '@jest/globals';

const {
  DELEGATION_BRIEF_GUIDANCE,
  getToolPrompt,
  subAgentToolSchema,
  buildSubAgentSystemPrompt,
  SubAgentTool,
} = await import('../src/tools/impl/subAgentTool.ts');
const { getToolSystemPrompt } = await import('../src/tools/tools.ts');

describe('run_subagents delegation brief', () => {
  test('is the description of the prompt parameter', () => {
    expect(
      subAgentToolSchema.parameters.properties.agents.items.properties.prompt.description
    ).toBe(DELEGATION_BRIEF_GUIDANCE);
  });

  test.each(['Goal:', 'Context:', 'Approach:', 'Limits:', 'when to stop', 'Report:'])(
    'asks for %s',
    (part) => {
      expect(DELEGATION_BRIEF_GUIDANCE).toContain(part);
    }
  );

  test('appears in the system prompt exactly once', () => {
    expect(getToolPrompt()).toContain(DELEGATION_BRIEF_GUIDANCE);
    expect(getToolSystemPrompt(true).split(DELEGATION_BRIEF_GUIDANCE)).toHaveLength(2);
  });

  test('the sub-agent is told to follow the report form it was asked for', () => {
    expect(buildSubAgentSystemPrompt()).toContain('in the form the task asks for');
  });
});

describe('share_summaries that is not true or false', () => {
  test.each(['false', 'true', 0, 1, null])('fails the whole call (%j)', async (value) => {
    const { content } = await new SubAgentTool().execute({
      agents: [{ id: 'a', prompt: 'go' }],
      share_summaries: value,
    });
    expect(content).toContain('"share_summaries" must be true or false');
    expect(content).toContain('No agent was run');
  });
});

describe('share_summaries on an individual agent', () => {
  test.each([false, true])('fails the whole call and says where it goes (%s)', async (value) => {
    const { content } = await new SubAgentTool().execute({
      agents: [
        { id: 'a', prompt: 'go' },
        { id: 'b', prompt: 'go', share_summaries: value },
      ],
    });
    expect(content).toContain('invalid agent at index 1');
    expect(content).toContain('No agent was run');
    expect(content).toContain('beside "agents"');
  });
});
