/**
 * A sub-agent's real history is saved as it works, and the run's end is
 * recorded: stopped, failed or completed. In-memory store, fake model.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import Database from 'better-sqlite3';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { enterScratchCwd, startFakeOllama } from './helpers/fakeOllama.mjs';

const scratch = enterScratchCwd('locopilot-subagent-checkpoints');
const { SubAgentTool } = await import('../src/tools/impl/subAgentTool.ts');
const { createSubagentRunStore, ensureSubagentRunsTable } =
  await import('../src/services/subagentRuns/store.ts');

const SESSION = 1;
const notesPath = path.join(scratch.dir, 'notes.txt');
let fake;
let store;
let controller;
let behaviour;

const subAgent = () => ({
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
});

const run = (context = {}) =>
  new SubAgentTool(async () => store).execute(
    { agents: [{ id: 'a', prompt: 'go' }] },
    undefined,
    undefined,
    { subAgent: subAgent(), toolCallId: 'call-9', ...context },
    controller.signal
  );

const readCall = {
  toolCalls: [{ id: 'r1', function: { name: 'read_file', arguments: { path: notesPath } } }],
};

beforeAll(async () => {
  writeFileSync(notesPath, 'some notes');
  fake = await startFakeOllama((call) => behaviour(call));
});

beforeEach(() => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY)');
  db.exec(`INSERT INTO sessions (id) VALUES (${SESSION})`);
  ensureSubagentRunsTable(db);
  store = createSubagentRunStore(db);
  controller = new AbortController();
});

afterAll(async () => {
  await fake.close();
  scratch.leave();
});

describe('saved runs', () => {
  test('a run stopped on its second model call keeps its history and is marked stopped', async () => {
    behaviour = ({ index }) => {
      if (index === 1) return readCall;
      controller.abort();
      return { text: 'never read' };
    };
    const result = await run({ sessionId: SESSION });

    const [saved] = store.listForSession(SESSION);
    expect(saved).toMatchObject({ agentId: 'a', status: 'stopped', parentToolCallId: 'call-9' });
    const record = store.get(saved.handle, SESSION);
    expect(record.messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
    expect(record.messages[3].content).toContain('some notes');
    expect(result.content).toContain(`Saved run: ${saved.handle}`);
    expect(result.savedRuns).toEqual([{ agentId: 'a', handle: saved.handle, status: 'stopped' }]);
  });

  test('a failed run is marked failed with its reason', async () => {
    behaviour = () => ({ status: 400, errorBody: { error: 'bad request' } });
    const result = await run({ sessionId: SESSION });

    const [saved] = store.listForSession(SESSION);
    expect(saved.status).toBe('failed');
    expect(saved.failure).toBeTruthy();
    expect(result.content).toContain(`Saved run: ${saved.handle}`);
    expect(result.savedRuns).toEqual([{ agentId: 'a', handle: saved.handle, status: 'failed' }]);
  });

  test('a completed run is marked completed', async () => {
    behaviour = () => ({ text: 'all done' });
    const result = await run({ sessionId: SESSION });
    expect(store.listForSession(SESSION).map((saved) => saved.status)).toEqual(['completed']);
    expect(result.savedRuns).toBeUndefined();
  });

  test('nothing is saved without a conversation', async () => {
    behaviour = () => ({ text: 'all done' });
    await run();
    expect(store.listForSession(SESSION)).toEqual([]);
  });
});
