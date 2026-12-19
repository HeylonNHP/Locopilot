/**
 * Saved sub-agent runs: the table, its handles, and what a snapshot keeps.
 * An in-memory database, so nothing here can touch the real locopilot.db.
 */

import { beforeEach, describe, expect, test } from '@jest/globals';
import Database from 'better-sqlite3';

const { createSubagentRunStore, ensureSubagentRunsTable, snapshotMessages } =
  await import('../src/services/subagentRuns/store.ts');

const DAY = 24 * 60 * 60 * 1000;
let db;
let clock;
let store;

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY)');
  db.exec('INSERT INTO sessions (id) VALUES (1), (2)');
  ensureSubagentRunsTable(db);
  clock = 1_000_000;
  store = createSubagentRunStore(db, () => clock);
});

const state = (extra = {}) => ({
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'go', pruned: { parts: { text: 'model' } } },
  ],
  turn: 3,
  workingDirectory: '/work',
  compactionCount: 1,
  ...extra,
});

describe('create, save and read', () => {
  test('round-trips the saved state, pruning marks included', () => {
    const handle = store.create({ sessionId: 1, parentToolCallId: 'call-1', agentId: 'a' });
    expect(handle).toMatch(/^sa_[\da-f]{12}$/);
    expect(store.saveState(handle, state())).toBe(true);

    const run = store.get(handle, 1);
    expect(run).toMatchObject({
      agentId: 'a',
      status: 'running',
      turn: 3,
      workingDirectory: '/work',
    });
    expect(run.messages).toEqual(state().messages);
  });

  test('a handle is only readable from its own session', () => {
    const handle = store.create({ sessionId: 1, parentToolCallId: '', agentId: 'a' });
    expect(store.get(handle, 2)).toBeNull();
  });

  test('status and failure are stored; an unknown handle changes nothing', () => {
    const handle = store.create({ sessionId: 1, parentToolCallId: '', agentId: 'a' });
    expect(store.setStatus(handle, 'failed', 'boom')).toBe(true);
    expect(store.get(handle, 1)).toMatchObject({ status: 'failed', failure: 'boom' });
    expect(store.setStatus('sa_nope', 'stopped')).toBe(false);
    expect(store.saveState('sa_nope', state())).toBe(false);
  });
});

describe('snapshotMessages', () => {
  test('replaces images with a note and drops UI-only and stale fields', () => {
    const [tool] = snapshotMessages([
      {
        role: 'tool',
        content: 'shot',
        images: ['AAAA', 'BBBB'],
        budgetNote: 'room left',
        subagentTraces: [],
      },
    ]);
    expect(tool.images).toBeUndefined();
    expect(tool.budgetNote).toBeUndefined();
    expect(tool.subagentTraces).toBeUndefined();
    expect(tool.content).toMatch(/^shot\n\[2 images omitted/);
  });
});

describe('lifecycle', () => {
  test('deleting the session deletes its runs', () => {
    const handle = store.create({ sessionId: 1, parentToolCallId: '', agentId: 'a' });
    db.prepare('DELETE FROM sessions WHERE id = 1').run();
    expect(store.get(handle, 1)).toBeNull();
    expect(store.listForSession(1)).toEqual([]);
  });

  test('prune removes finished runs by age and by per-session count, never a running one', () => {
    const make = (status) => {
      const handle = store.create({ sessionId: 1, parentToolCallId: '', agentId: status });
      store.setStatus(handle, status);
      return handle;
    };
    const old = make('stopped');
    const running = store.create({ sessionId: 1, parentToolCallId: '', agentId: 'live' });
    clock += 40 * DAY;
    const newer = [make('failed'), make('completed'), make('stopped')];
    clock += 1;

    expect(store.prune({ maxAgeMs: 30 * DAY, maxPerSession: 2 })).toBe(2);
    const left = store.listForSession(1).map((run) => run.handle);
    expect(left).not.toContain(old);
    expect(left).toContain(running);
    expect(left).toHaveLength(3);
    expect(newer.filter((handle) => left.includes(handle))).toHaveLength(2);
  });
});
