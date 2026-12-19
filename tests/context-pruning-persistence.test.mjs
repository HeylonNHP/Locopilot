/**
 * Context pruning outside the pure rules: the `pruned` mark is saved and
 * loaded, validated at the boundaries, applied (never sent) on the wire, counted
 * as sent, applied before compaction, and the events are recorded and reported.
 *
 * ISOLATION: `DB_PATH` is `process.cwd()`-relative, so this chdirs into a
 * scratch directory BEFORE importing `history.ts`.
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { runScenario } from './helpers/compactionHarness.mjs';
import { enterScratchCwd } from './helpers/fakeOllama.mjs';

const MODEL = 'test-model';
const MARKER = 'PRUNED-MARKER';
const script = path.resolve('scripts/context-pruning-report.mjs');

let scratch;
let history;
let isChatMessage;
let sanitizeChatMessage;
let toWireMessages;
let countMessagesTokens;
let compactHistory;
let TOOL_DISTILL_SYSTEM_PROMPT;

beforeAll(async () => {
  scratch = enterScratchCwd('locopilot-context-pruning');
  history = await import('../src/services/history.ts');
  ({ isChatMessage } = await import('../src/services/chatMessageGuard.ts'));
  ({ sanitizeChatMessage } = await import('../src/services/textUtils.ts'));
  ({ toWireMessages } = await import('../src/services/wireMessages.ts'));
  ({ countMessagesTokens } = await import('../src/services/tokenizer.ts'));
  ({ compactHistory } = await import('../src/services/compact/orchestrate.ts'));
  ({ TOOL_DISTILL_SYSTEM_PROMPT } = await import('../src/services/compact/constants.ts'));
});

afterAll(() => {
  scratch?.leave();
});

const lines = (label, count) =>
  Array.from({ length: count }, (_, index) => `${label} line ${index}: value=${index * 7919}`).join(
    '\n'
  );

const newSession = () =>
  history.createSession('pruning', {
    model: MODEL,
    providerId: null,
    compaction: { kind: 'inherit-default' },
    reasoningEffort: null,
    compactionReasoningEffort: null,
  });

const conversation = () => [
  { role: 'user', content: 'read it' },
  {
    role: 'assistant',
    content: '',
    thinking: 'long plan',
    tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: { path: 'a' } } }],
    pruned: { parts: { thinking: 'model' } },
  },
  {
    role: 'tool',
    content: lines(MARKER, 80),
    tool_call_id: 'c1',
    images: ['aGVsbG8='],
    pruned: { parts: { result: 'auto' } },
  },
];

const openDb = () => new Database(path.join(scratch.dir, 'locopilot.db'));

describe('the database', () => {
  test('a mark survives save, load, the counting load and a second save; restore removes it', () => {
    const id = newSession();
    history.updateSessionMessages(id, conversation());
    history.updateSessionMessages(id, history.loadSessionMessages(id));

    const loaded = history.loadSessionMessages(id);
    expect(loaded.map((m) => m.pruned)).toStrictEqual([
      undefined,
      { parts: { thinking: 'model' } },
      { parts: { result: 'auto' } },
    ]);
    // The originals are untouched.
    expect(loaded[2].content).toBe(conversation()[2].content);
    expect(loaded[1].thinking).toBe('long plan');
    const counting = history.loadSessionMessagesForCounting(id);
    expect(counting.map((m) => m.pruned)).toStrictEqual(loaded.map((m) => m.pruned));
    expect(countMessagesTokens(counting, MODEL)).toBe(countMessagesTokens(loaded, MODEL));

    delete loaded[2].pruned;
    history.updateSessionMessages(id, loaded);
    expect(history.loadSessionMessages(id)[2].pruned).toBeUndefined();
  });

  test.each(['not json', '{"parts":{}}', '{"parts":{"user":"model"}}', '[1]'])(
    'a malformed cell (%s) reads as no mark',
    (cell) => {
      const id = newSession();
      history.updateSessionMessages(id, conversation());
      const db = openDb();
      db.prepare('UPDATE messages SET pruned = ? WHERE session_id = ?').run(cell, id);
      db.close();
      expect(history.loadSessionMessages(id).some((m) => m.pruned)).toBe(false);
      expect(history.loadSessionMessagesForCounting(id).some((m) => m.pruned)).toBe(false);
    }
  );
});

describe('the boundaries', () => {
  test('the sanitiser copies the mark', () => {
    const message = conversation()[2];
    const clean = sanitizeChatMessage(message);
    expect(clean.pruned).toStrictEqual(message.pruned);
    expect(clean.pruned.parts).not.toBe(message.pruned.parts);
  });

  test.each([
    [{ parts: { result: 'model', arguments: 'auto' } }, true],
    [{ parts: {} }, true],
    [{ parts: { result: 'user' } }, false],
    [{ parts: { content: 'model' } }, false],
    [{ parts: [] }, false],
    [{}, false],
    [null, false],
    ['result', false],
  ])('the guard on pruned=%j', (pruned, ok) => {
    expect(isChatMessage({ role: 'tool', content: '', pruned })).toBe(ok);
    // With traces present as well, both are checked.
    expect(isChatMessage({ role: 'tool', content: '', subagentTraces: [], pruned })).toBe(ok);
    expect(isChatMessage({ role: 'tool', content: '', subagentTraces: 'x', pruned })).toBe(false);
  });
});

describe('the wire and the count', () => {
  test('pruned parts are stubbed, the budget note follows the stub, the input is unchanged', () => {
    const messages = conversation();
    messages[2].budgetNote = 'BUDGET-NOTE';
    const before = structuredClone(messages);
    const wire = toWireMessages(messages);

    expect(wire.some((m) => 'pruned' in m || 'budgetNote' in m)).toBe(false);
    expect(wire[1].thinking).toBeUndefined();
    expect(wire[2].content).toContain('removed from context');
    expect(wire[2].content).toContain('BUDGET-NOTE');
    expect(wire[2].content).not.toContain(MARKER);
    expect(wire[2].images).toBeUndefined();
    expect(wire[0]).toBe(messages[0]);
    expect(messages).toStrictEqual(before);
  });

  test('the same array when nothing applies', () => {
    const messages = [{ role: 'user', content: 'hi' }];
    expect(toWireMessages(messages)).toBe(messages);
  });

  test('the token count drops by what was removed', () => {
    const marked = conversation();
    const unmarked = marked.map((message) => {
      const copy = { ...message };
      delete copy.pruned;
      return copy;
    });
    expect(countMessagesTokens(marked, MODEL)).toBeLessThan(
      countMessagesTokens(unmarked, MODEL) - 500
    );
    expect(countMessagesTokens(marked, MODEL)).toBe(
      countMessagesTokens(toWireMessages(marked), MODEL)
    );
  });
});

describe('compaction', () => {
  test('no model call is sent what was removed, and the input keeps it', async () => {
    const chatter = (label) =>
      Array.from({ length: 16 }, (_, index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `Message ${index}.\n${lines(`${label}${index}`, 14)}`,
      }));
    const marked = conversation();
    marked[0] = { role: 'user', content: 'read it' };
    const messages = [
      { role: 'system', content: 'sys' },
      ...chatter('a'),
      ...marked,
      ...chatter('b'),
    ];
    const run = await runScenario({
      distillSystemPrompt: TOOL_DISTILL_SYSTEM_PROMPT,
      respond: () => ({ text: 'summary of the older turns' }),
      run: (ctx) => compactHistory({ ctx, model: MODEL, messages, numCtx: 8192 }),
    });
    expect(run.error).toBeUndefined();
    expect(run.fake.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(run.fake.requests)).not.toContain(MARKER);
    expect(JSON.stringify(run.value.newMessages)).not.toContain(MARKER);
    expect(run.value.newMessages.some((m) => m.pruned)).toBe(false);
    expect(messages.some((m) => m.content.includes(MARKER))).toBe(true);
  });
});

describe('context events and the report', () => {
  const report = (file) => execFileSync(process.execPath, [script, file], { encoding: 'utf8' });

  test('records rows that outlive the session, never throws, and reports them', () => {
    const sessionId = newSession();
    const base = { sessionId, requestId: 'r1', model: MODEL };
    history.recordContextEvent({
      ...base,
      event: 'prune',
      source: 'model',
      tokensBefore: 5000,
      tokensAfter: 2000,
      itemCount: 4,
      detail: { result: 3, arguments: 1, text: 0, thinking: 0 },
    });
    history.recordContextEvent({ ...base, event: 'restore', source: 'model', itemCount: 1 });
    history.recordContextEvent({
      ...base,
      event: 'refetch',
      source: 'model',
      detail: { tool: 'read_file' },
    });
    // A sub-agent's use does not count as the main turn's.
    history.recordContextEvent({ requestId: 'r2', agentId: 'a', event: 'list' });
    history.recordContextEvent({ ...base, event: 'refused' });
    history.recordContextEvent({
      ...base,
      event: 'turn_end',
      detail: { toolCalls: 10, modelPrunes: 1, autoStubs: 0, compactions: 0, savedTokens: 3000 },
    });
    history.recordContextEvent({
      sessionId: sessionId + 1000,
      requestId: 'r2',
      event: 'turn_end',
      detail: { toolCalls: 4, modelPrunes: 0, autoStubs: 0, compactions: 2, savedTokens: 0 },
    });
    expect(() => history.recordContextEvent({ event: 'list', detail: { bad: 1n } })).not.toThrow();

    history.deleteSession(sessionId);
    const db = openDb();
    const rows = db.prepare('SELECT * FROM context_events ORDER BY id').all();
    db.close();
    expect(rows).toHaveLength(7);
    expect(rows[0].created_at).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);

    const text = report(path.join(scratch.dir, 'locopilot.db'));
    expect(text).toContain('prune (model): 1');
    expect(text).toContain('by model prunes: 3,000 in 1 prunes, 4 items');
    expect(text).toContain('turns offered the tool: 1 of 2 (50.0%)');
    expect(text).toContain('restored: 1 of 4 (25.0%)');
    expect(text).toContain('fetched again: 1 of 4 (25.0%)');
    expect(text).toContain('read_file: 1');
    expect(text).toContain('removed by the model: 1 of 4 (25.0%)');
    expect(text).toContain('turns with pruning: 1, 0 compactions');
    expect(text).toContain('turns without: 1, 2 compactions (2.00 each, 50.00 per 100 tool calls)');
    expect(text).toContain('Refused calls: 1');
  });

  test('a database without the table', () => {
    const file = path.join(scratch.dir, 'empty.db');
    new Database(file).close();
    expect(report(file)).toContain('nothing has been recorded');
  });
});
