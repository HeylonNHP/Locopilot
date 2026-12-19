/**
 * get_subagent_transcript: bounded, tail-first, and only for this conversation.
 * Pure renderer plus the tool over an in-memory store.
 */

import { beforeEach, describe, expect, test } from '@jest/globals';
import Database from 'better-sqlite3';

const { renderTranscript } = await import('../src/services/subagentRuns/transcript.ts');
const { executeGetSubagentTranscript } =
  await import('../src/tools/impl/getSubagentTranscriptTool.ts');
const { createSubagentRunStore, ensureSubagentRunsTable } =
  await import('../src/services/subagentRuns/store.ts');

/** A run of `count` turns, each one tool call with a result of `resultChars`. */
const makeMessages = (count, resultChars = 50) => [
  { role: 'system', content: 'SYSTEM PROMPT' },
  { role: 'user', content: 'the original task' },
  ...Array.from({ length: count }, (_, i) => [
    {
      role: 'assistant',
      content: `thinking out loud ${i + 1}`,
      tool_calls: [{ id: `c${i}`, function: { name: 'read_file', arguments: { path: `f${i}` } } }],
    },
    { role: 'tool', content: `RESULT-${i + 1} ${'x'.repeat(resultChars)}`, tool_call_id: `c${i}` },
  ]).flat(),
];

const run = (messages, extra = {}) => ({
  handle: 'sa_abc',
  agentId: 'worker',
  status: 'failed',
  turn: 0,
  failure: 'boom',
  compactionCount: 0,
  messages,
  ...extra,
});

describe('renderTranscript', () => {
  test('shows the newest turns, says how many were left out, and hides the system prompt', () => {
    const text = renderTranscript(run(makeMessages(8)), { lastTurns: 2 });
    expect(text).toContain('RESULT-8');
    expect(text).toContain('RESULT-7');
    expect(text).not.toContain('RESULT-6');
    expect(text).toContain('showing the last 2 of 8 turns');
    expect(text).toContain('failure: boom');
    expect(text).not.toContain('SYSTEM PROMPT');
  });

  test('over max_chars it cuts the OLDEST text and announces it', () => {
    const text = renderTranscript(run(makeMessages(6, 1400)), { lastTurns: 6, maxChars: 3000 });
    expect(text).toContain('earlier characters omitted');
    expect(text).toContain('RESULT-6');
    expect(text).not.toContain('RESULT-1 ');
  });

  test('one huge result is clipped on its own', () => {
    const text = renderTranscript(run(makeMessages(1, 20_000)), { maxChars: 60_000 });
    expect(text).toMatch(/\[\d+ more characters]/);
    expect(text.length).toBeLessThan(4000);
  });

  test('tools_only drops the model text and shortens results', () => {
    const text = renderTranscript(run(makeMessages(1, 1000)), { toolsOnly: true });
    expect(text).toContain('tool call: read_file');
    expect(text).not.toContain('thinking out loud');
    expect(text).toMatch(/more characters/);
  });
});

describe('get_subagent_transcript', () => {
  let store;
  let handle;
  const ask = (args, sessionId = 1) =>
    executeGetSubagentTranscript(args, { sessionId }, async () => store);

  beforeEach(() => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY)');
    db.exec('INSERT INTO sessions (id) VALUES (1), (2)');
    ensureSubagentRunsTable(db);
    store = createSubagentRunStore(db);
    handle = store.create({ sessionId: 1, parentToolCallId: 'c', agentId: 'worker' });
    store.saveState(handle, {
      messages: makeMessages(2),
      turn: 2,
      workingDirectory: null,
      compactionCount: 0,
    });
    store.setStatus(handle, 'stopped');
  });

  test('reads a saved run', async () => {
    const result = await ask({ handle });
    expect(result.content).toContain(`(${handle}): stopped`);
    expect(result.content).toContain('RESULT-2');
  });

  test("with no handle it lists the conversation's runs", async () => {
    const result = await ask({});
    expect(result.content).toContain(handle);
    expect(result.content).toContain('stopped');
  });

  test.each([
    ["another conversation's run", () => ({ handle }), 2, /no saved run/],
    ['a bad number', () => ({ handle, last_n_turns: 0 }), 1, /positive integers/],
    ['a bad flag', () => ({ handle, tools_only: 'yes' }), 1, /true or false/],
  ])('refuses %s', async (_name, args, sessionId, message) => {
    const result = await ask(args(), sessionId);
    expect(result.content).toMatch(message);
  });
});
