/**
 * resume_subagent: a stopped or failed run carries on from its saved history,
 * under the same handle; anything else is refused. In-memory store, fake model.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import Database from 'better-sqlite3';

import { enterScratchCwd, startFakeOllama } from './helpers/fakeOllama.mjs';

const scratch = enterScratchCwd('locopilot-subagent-resume');
const { SubAgentTool, buildResumeMessage } = await import('../src/tools/impl/subAgentTool.ts');
const { createSubagentRunStore, ensureSubagentRunsTable } =
  await import('../src/services/subagentRuns/store.ts');

let fake;
let store;
let handle;

const saved = [
  { role: 'system', content: 'sys' },
  { role: 'user', content: 'original task' },
  {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'r1', function: { name: 'read_file', arguments: { path: 'a' } } }],
  },
  { role: 'tool', content: 'file text', tool_call_id: 'r1' },
];

const resume = (args, context = {}) =>
  new SubAgentTool(async () => store).resume(args, undefined, undefined, {
    sessionId: 1,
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
    ...context,
  });

beforeAll(async () => {
  fake = await startFakeOllama(() => ({ text: 'finished the job' }));
});

beforeEach(() => {
  fake.requests.length = 0;
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY)');
  db.exec('INSERT INTO sessions (id) VALUES (1), (2)');
  ensureSubagentRunsTable(db);
  store = createSubagentRunStore(db);
  handle = store.create({ sessionId: 1, parentToolCallId: 'c', agentId: 'worker' });
  store.saveState(handle, { messages: saved, turn: 4, workingDirectory: null, compactionCount: 0 });
  store.setStatus(handle, 'stopped');
});

afterAll(async () => {
  await fake.close();
  scratch.leave();
});

describe('resuming a stopped run', () => {
  test('sends the saved history first, then the interruption notice and the instruction', async () => {
    const result = await resume({ handle, instruction: 'skip the flaky step' });

    const sent = fake.requests[0].body.messages;
    expect(sent.slice(0, 4).map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
    expect(sent[1].content).toBe('original task');
    expect(sent.at(-1).role).toBe('user');
    expect(sent.at(-1).content).toMatch(/^\[Resumed]/);
    expect(sent.at(-1).content).toContain('skip the flaky step');
    expect(result.content).toContain('finished the job');
  });

  test('is saved under the same handle and ends completed', async () => {
    await resume({ handle });
    expect(store.listForSession(1)).toHaveLength(1);
    expect(store.get(handle, 1)).toMatchObject({ status: 'completed', agentId: 'worker' });
  });
});

describe('refusals', () => {
  test.each([
    ['an unknown handle', () => ({ handle: 'sa_000000000000' }), /no saved run/],
    ['a missing handle', () => ({}), /"handle" is required/],
    [
      'a run that already finished',
      () => {
        store.setStatus(handle, 'completed');
        return { handle };
      },
      /already finished/,
    ],
  ])('%s', async (_name, args, message) => {
    const result = await resume(args());
    expect(result.content).toMatch(message);
    expect(fake.requests).toHaveLength(0);
  });

  test("another conversation's run is not found", async () => {
    const result = await resume({ handle }, { sessionId: 2 });
    expect(result.content).toMatch(/no saved run/);
  });
});

describe('buildResumeMessage', () => {
  test('says why, and puts the orchestrator last', () => {
    const text = buildResumeMessage({ status: 'failed', failure: 'boom', instruction: ' try X ' });
    expect(text).toMatch(/failed before it finished \(boom\)/);
    expect(text.endsWith('try X')).toBe(true);
  });
});
