/**
 * `/dump` prints sub-agent traces as steps (docs/SUBAGENT_BUBBLES_PLAN.md,
 * Phase 5, D2), in full, under the tool message that carries them.
 */

import { describe, expect, test } from '@jest/globals';

import { buildConversationDumpMarkdown } from '../src/services/historyDump.ts';
import { groupStepsByTurn, labelTurnGroups } from '../src/services/subagentSteps.ts';
import { countSubagentTraces, renderSubagentTraces } from '../src/services/subagentTraceDump.ts';

const TRACE = {
  agentId: 'researcher',
  finalTurn: 3,
  steps: [
    { kind: 'notice', turn: 0, text: 'Starting agent', tone: 'info' },
    { kind: 'thinking', turn: 1, text: 'I should read the file.' },
    { kind: 'text', turn: 1, text: 'Reading it now.' },
    {
      kind: 'tool',
      turn: 1,
      callId: '1.0',
      name: 'read_file',
      arguments: '{"path":"a.txt"}',
      progress: 'opening\nreading',
      result: { text: 'file body', isError: false },
    },
    // A retried call: the stored numbers skip 2.
    { kind: 'notice', turn: 3, text: 'Retrying this turn', tone: 'warning' },
    {
      kind: 'tool',
      turn: 3,
      callId: '3.0',
      name: 'fetch_image',
      arguments: '{}',
      progress: '',
      result: { text: 'refused', isError: true, images: 2 },
    },
    { kind: 'text', turn: 3, text: '   ' },
    { kind: 'text', turn: 3, text: 'The report.' },
  ],
};

function dumpWith(messages) {
  return buildConversationDumpMarkdown({
    currentModel: 'm',
    baseUrl: 'http://127.0.0.1:1',
    runtimeNumCtx: null,
    systemPrompt: '',
    messages,
  });
}

describe('renderSubagentTraces', () => {
  test('prints every kind of step, turn by turn, with the final report marked', () => {
    const md = renderSubagentTraces([TRACE]);
    expect(md).toContain('### Sub-agent Traces (1)');
    expect(md).toContain(
      '#### Sub-agent `researcher` (2 model calls, 2 tool calls, with a final report)'
    );
    expect(md).toContain('##### Before the first turn');
    expect(md).toContain('##### Turn 1\n');
    // Numbered by position, as on the page; the stored number is kept.
    expect(md).toContain('##### Turn 2 (model call 3) — final report');
    expect(md).toContain('**Reasoning**\n\n```text\nI should read the file.\n```');
    expect(md).toContain('**Reply**\n\n```markdown\nReading it now.\n```');
    expect(md).toContain('**Notice (warning)**\n\n```text\nRetrying this turn\n```');
    expect(md).toContain('**Tool `read_file`** (call 1.0, finished)');
    expect(md).toContain('Arguments:\n\n```json\n{"path":"a.txt"}\n```');
    expect(md).toContain('Progress:\n\n```text\nopening\nreading\n```');
    expect(md).toContain('Result (9 characters):\n\n```text\nfile body\n```');
    expect(md).toContain('**Tool `fetch_image`** (call 3.0, failed)');
    expect(md).toContain('Result (7 characters; 2 images, not kept in the trace):');
  });

  test('steps come out in the order they were written', () => {
    const md = renderSubagentTraces([TRACE]);
    const order = [
      'Starting agent',
      'I should read',
      'Reading it now',
      'file body',
      'Retrying',
      'refused',
      'The report.',
    ];
    const positions = order.map((text) => md.indexOf(text));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  test('a whitespace-only reply piece is skipped, as on the page', () => {
    const md = renderSubagentTraces([TRACE]);
    expect(md).not.toContain('```markdown\n   \n```');
  });

  test('nothing is cut: a 200,000-character tool result is written whole', () => {
    const big = 'x'.repeat(200_000);
    const trace = {
      agentId: 'a',
      steps: [
        {
          kind: 'tool',
          turn: 1,
          callId: '1.0',
          name: 'fetch_url',
          arguments: '{}',
          progress: '',
          result: { text: big, isError: false },
        },
      ],
    };
    const md = renderSubagentTraces([trace]);
    expect(md).toContain(`\`\`\`text\n${big}\n\`\`\``);
    expect(md).toContain('Result (200000 characters)');
  });

  test('a result containing a code fence cannot close its own block', () => {
    const text = 'before\n```\nafter';
    const trace = {
      agentId: 'a',
      steps: [
        {
          kind: 'tool',
          turn: 1,
          callId: '1.0',
          name: 'read_file',
          arguments: '{}',
          progress: '',
          result: { text, isError: false },
        },
      ],
    };
    expect(renderSubagentTraces([trace])).toContain(`\`\`\`\`text\n${text}\n\`\`\`\``);
  });

  test('a card with no result is reported as interrupted', () => {
    const trace = {
      agentId: 'a',
      steps: [
        {
          kind: 'tool',
          turn: 1,
          callId: '1.0',
          name: 'run_command',
          arguments: '{}',
          progress: '',
        },
      ],
    };
    const md = renderSubagentTraces([trace]);
    expect(md).toContain('(call 1.0, no result (interrupted))');
    expect(md).not.toContain('Result (');
    expect(md).toContain('no final report');
  });

  test('a trace saved before steps existed is printed as its flat text', () => {
    const md = renderSubagentTraces([{ agentId: 'old', content: 'line one\nline two' }]);
    expect(md).toContain('#### Sub-agent `old` (saved before steps existed: flat text)');
    expect(md).toContain('```text\nline one\nline two\n```');
  });

  test('the body is untrusted: malformed traces are skipped, unknown steps dropped', () => {
    const md = renderSubagentTraces([
      null,
      { agentId: 7, steps: [] },
      {
        agentId: 'ok',
        steps: [
          { kind: 'video', turn: 1 },
          { kind: 'text', turn: 1, text: 'kept' },
        ],
      },
    ]);
    expect(md).toContain('### Sub-agent Traces (1)');
    expect(md).toContain('kept');
    expect(md).not.toContain('video');
    expect(renderSubagentTraces('not a list')).toBe('');
    expect(renderSubagentTraces(undefined)).toBe('');
  });

  test('a trace with no steps says so', () => {
    expect(renderSubagentTraces([{ agentId: 'a', steps: [] }])).toContain('_No steps recorded._');
  });
});

describe('the dump file', () => {
  const messages = [
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ function: { name: 'run_subagents', arguments: {} } }],
    },
    {
      role: 'tool',
      content: 'batch result',
      tool_call_id: 'c1',
      subagentTraces: [TRACE, { agentId: 'b', steps: [] }],
    },
  ];

  test('counts the traces in the summary', () => {
    expect(countSubagentTraces(messages)).toBe(2);
    expect(dumpWith(messages)).toContain('- Sub-agent Traces: 2');
    expect(dumpWith([{ role: 'user', content: 'hi' }])).toContain('- Sub-agent Traces: 0');
  });

  test('prints the traces inside the tool message that carries them', () => {
    const md = dumpWith(messages);
    const toolMessage = md.indexOf('### Message 3 - tool');
    const traces = md.indexOf('### Sub-agent Traces (2)');
    expect(toolMessage).toBeGreaterThan(0);
    expect(traces).toBeGreaterThan(toolMessage);
    expect(md.indexOf('batch result')).toBeLessThan(traces);
  });

  test('a message with no traces gets no trace section', () => {
    expect(dumpWith([{ role: 'user', content: 'hi' }])).not.toContain('### Sub-agent Traces');
  });
});

describe('groupStepsByTurn (shared with the page)', () => {
  test('groups consecutive steps of one turn and keeps each group’s first index', () => {
    const groups = groupStepsByTurn(TRACE.steps);
    expect(groups.map((g) => [g.turn, g.first, g.steps.length])).toEqual([
      [0, 0, 1],
      [1, 1, 3],
      [3, 4, 4],
    ]);
  });
});

describe('labelTurnGroups (the one numbering rule for the page and /dump)', () => {
  // Turn 2 is only whitespace: the page does not show it, so it gets no
  // number, and the turn after it is "Turn 2" in both places.
  const steps = [
    { kind: 'notice', turn: 0, text: 'Starting', tone: 'info' },
    { kind: 'text', turn: 1, text: 'one' },
    { kind: 'text', turn: 2, text: '  \n ' },
    { kind: 'thinking', turn: 2, text: '' },
    { kind: 'text', turn: 4, text: 'three' },
  ];

  test('a blank-only turn is not shown and does not take a number', () => {
    expect(labelTurnGroups(groupStepsByTurn(steps))).toEqual([
      'Before the first turn',
      'Turn 1',
      null,
      'Turn 2',
    ]);
  });

  test('the dump numbers the turns the same way', () => {
    const md = renderSubagentTraces([{ agentId: 'a', steps }]);
    expect(md).toContain('##### Turn 1\n');
    expect(md).toContain('##### Turn 2 (model call 4)');
    expect(md).not.toContain('Turn 3');
  });

  test('a trace whose only turn is blank says no steps were recorded', () => {
    const md = renderSubagentTraces([{ agentId: 'a', steps: [steps[2]] }]);
    expect(md).toContain('_No steps recorded._');
  });
});
