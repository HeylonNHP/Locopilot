/** Adding messages to a saved conversation leaves the rows already there alone. */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

import { enterScratchCwd } from './helpers/fakeOllama.mjs';

let scratch;
let history;
let queue;

beforeAll(async () => {
  scratch = enterScratchCwd('locopilot-append');
  history = await import('../src/services/history.ts');
  queue = await import('../src/app/lib/sessionWriteQueue.ts');
});

afterAll(() => scratch?.leave());

const user = (content) => ({ role: 'user', content });
const toolResult = { role: 'tool', content: 'out', tool_call_id: 'call-1' };

const session = () =>
  history.createSession('test', {
    model: 'test-model',
    providerId: null,
    compaction: { kind: 'inherit-default' },
  });
const load = (id) => history.loadSessionMessages(id);
const stored = (id) => history.listSessions().find((s) => s.id === id);
const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('appendSessionMessages', () => {
  test('keeps the ids of saved rows and sorts the new ones after them', () => {
    const id = session();
    history.updateSessionMessages(id, [user('one'), user('two')]);
    const before = load(id);

    history.appendSessionMessages(id, [user('three')]);

    const after = load(id);
    expect(after.map((m) => m.content)).toEqual(['one', 'two', 'three']);
    expect(after.slice(0, 2).map((m) => m.id)).toEqual(before.map((m) => m.id));
    expect(after[2].id).toBeGreaterThan(before[1].id);
  });

  test('stores what a full rewrite would store', () => {
    const messages = [
      { role: 'system', content: 'prompt' },
      { ...user('hi'), createdAt: '2026-12-19T00:00:00.000Z' },
      {
        role: 'assistant',
        content: '',
        thinking: 'hmm',
        tool_calls: [{ id: 'call-1', function: { name: 'read_file', arguments: {} } }],
      },
      {
        ...toolResult,
        images: ['aGk='],
        pruned: { parts: { result: 'model' } },
        subagentTraces: [{ agentId: 'a', steps: [{ kind: 'text', turn: 1, text: 't' }] }],
      },
      { role: 'tool', content: 'display only' },
    ];
    const rewritten = session();
    const appended = session();

    history.updateSessionMessages(rewritten, messages);
    history.appendSessionMessages(appended, messages);

    const withoutIds = (id) => load(id).map(({ id: _id, ...rest }) => rest);
    expect(withoutIds(appended)).toEqual(withoutIds(rewritten));
    expect(withoutIds(appended).map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
  });

  test('moves the conversation up even when there is nothing to store', async () => {
    const older = session();
    await pause();
    const newer = session();
    await pause();

    history.appendSessionMessages(older, []);

    const ids = history.listSessions().map((s) => s.id);
    expect(ids.indexOf(older)).toBeLessThan(ids.indexOf(newer));
  });

  test('stores nothing when one message fails, so a retry cannot duplicate', async () => {
    const id = session();
    const before = stored(id).updated_at;
    await pause();
    const broken = {
      role: 'user',
      get content() {
        throw new Error('broken message');
      },
    };

    expect(() => history.appendSessionMessages(id, [user('ok'), broken])).toThrow('broken');

    expect(load(id)).toEqual([]);
    expect(stored(id).updated_at).toBe(before);
  });
});

describe('the queued writes', () => {
  test('refuse a session that no longer exists', async () => {
    await expect(queue.enqueueSessionAppend(999_999, [user('x')])).rejects.toThrow(
      'no longer exists'
    );
    await expect(queue.enqueueSessionReplace(999_999, () => [])).rejects.toThrow(
      'no longer exists'
    );
  });

  test('a replacement is built when its turn in the queue comes', async () => {
    const id = session();
    let release;
    const held = queue.enqueueSessionOperation(id, () => new Promise((r) => (release = r)));
    let built = false;
    const write = queue.enqueueSessionReplace(id, () => {
      built = true;
      return [user('summary')];
    });
    await pause();
    expect(built).toBe(false);

    release();
    await Promise.all([held, write]);
    expect(load(id).map((m) => m.content)).toEqual(['summary']);
  });
});
