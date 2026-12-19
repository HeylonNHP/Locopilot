/**
 * Tests for context pruning's pure rules, its label and its `/dump` line.
 * No network, no model, no database.
 */

import { describe, expect, test } from '@jest/globals';

import { SUMMARY_PREAMBLE } from '../src/services/compact/constants.ts';
import { renderStub } from '../src/services/compact/recentFilesRender.ts';
import { buildConversationDumpMarkdown } from '../src/services/historyDump.ts';
import {
  applyPruning,
  AUTO_STUB_KEEP_RECENT,
  findPrunedCall,
  KEEP_ARGUMENT_CHARS,
  listPrunable,
  MANAGE_CONTEXT_TOOL,
  markItems,
  materialisePruning,
  messageKey,
  MIN_PRUNE_SAVING_TOKENS,
  planAutoStub,
  RECENT_FILES_PREFIX,
  reclaimableTokens,
  selectItems,
  syncPruneMarks,
} from '../src/services/historyPruning.ts';
import { describePruneMark } from '../src/services/pruneLabel.ts';

/** One "token" per character of what would be sent. */
const count = (message) => JSON.stringify(message).length;
const big = (letter = 'x', size = 3000) => letter.repeat(size);
const DEFAULT_ARGS = { path: '/a' };
const call = (id, name = 'read_file', args = DEFAULT_ARGS) => ({
  id,
  function: { name, arguments: args },
});
const asks = (...calls) => ({ role: 'assistant', content: '', tool_calls: calls });
const result = (id, content = big()) => ({ role: 'tool', tool_call_id: id, content });
const turn = (id, content, name) => [asks(call(id, name, { path: `/${id}` })), result(id, content)];
const resultItems = (messages) =>
  listPrunable(messages, count).filter((item) => item.part === 'result');

describe('protected rows', () => {
  test.each([
    ['user', { role: 'user', content: big() }],
    ['system', { role: 'system', content: big() }],
    ['compaction summary', { role: 'assistant', content: `${SUMMARY_PREAMBLE}\n\n${big()}` }],
    ['recent files stub', { role: 'assistant', content: `${RECENT_FILES_PREFIX}\n${big()}` }],
  ])('%s is never listed', (_name, message) => {
    expect(listPrunable([message], count)).toEqual([]);
  });

  test('the prefix is what the stub renderer really writes', () => {
    const text = renderStub(
      [{ file: { path: '/a', tool: 'read_file', hits: 1, lastSeenAt: 0 } }],
      new Map(),
      0,
      false
    );
    expect(text.startsWith(RECENT_FILES_PREFIX)).toBe(true);
  });

  test('a tool result that starts with the same words is an ordinary result', () => {
    const messages = turn('c1', `${RECENT_FILES_PREFIX}${big()}`);
    expect(resultItems(messages)).toHaveLength(1);
  });

  test('positions skip system messages and are 1-based', () => {
    const items = resultItems([
      { role: 'system', content: 's' },
      { role: 'user', content: 'q' },
      ...turn('c1'),
    ]);
    expect(items[0]).toMatchObject({ position: 3, index: 3, tool: 'read_file' });
  });
});

describe('selecting', () => {
  test('a stale id is refused after the history changed under it', () => {
    const [item] = resultItems(turn('c1'));
    const now = resultItems(turn('c1', big('y')));
    const selection = selectItems(now, [item.id], 'prune');
    expect(selection.ok).toBe(false);
    expect(selection.error).toContain(item.id);
  });

  test('one unknown id refuses the whole call', () => {
    const items = resultItems(turn('c1'));
    expect(selectItems(items, [items[0].id, '99.result-dead'], 'prune').ok).toBe(false);
    expect(selectItems(items, [], 'prune').ok).toBe(false);
  });

  test('a saving below the minimum is refused; several small ones add up', () => {
    const small = big('s', MIN_PRUNE_SAVING_TOKENS - 100);
    const messages = [...turn('c1', small), ...turn('c2', small)];
    const items = resultItems(messages);
    expect(selectItems(items, [items[0].id], 'prune').ok).toBe(false);
    const both = selectItems(items, [items[0].id, items[1].id, items[1].id], 'prune');
    expect(both.ok).toBe(true);
    expect(both.items).toHaveLength(2);
    expect(both.savedTokens).toBe(items[0].savedTokens + items[1].savedTokens);
  });

  test('prune then restore gives back the original, without mutating it', () => {
    const messages = turn('c1');
    const original = messages[1];
    const snapshot = structuredClone(original);
    const items = resultItems(messages);
    markItems(messages, items, 'model');
    expect(messages[1]).not.toBe(original);
    expect(original).toEqual(snapshot);
    expect(messages[1].content).toBe(snapshot.content);
    expect(applyPruning(messages[1]).content).toContain('removed from context by you (3000');
    expect(applyPruning(messages[1]).pruned).toBeUndefined();

    const after = resultItems(messages);
    expect(after[0]).toMatchObject({ id: items[0].id, pruned: 'model' });
    expect(selectItems(after, [items[0].id], 'prune').ok).toBe(false);
    expect(reclaimableTokens(after)).toBe(0);
    const restore = selectItems(after, [items[0].id], 'restore');
    markItems(messages, restore.items, null);
    expect(messages[1]).toEqual(snapshot);
    expect(selectItems(resultItems(messages), [items[0].id], 'restore').ok).toBe(false);
  });
});

describe('what is sent', () => {
  test('long arguments are stubbed, short values are kept', () => {
    const args = {
      path: '/a/b.ts',
      limit: 5,
      exact: 'y'.repeat(KEEP_ARGUMENT_CHARS),
      content: big('z', KEEP_ARGUMENT_CHARS + 1),
      list: [big()],
    };
    const message = {
      ...asks(call('c1', 'write_file', args)),
      pruned: { parts: { arguments: 'model' } },
    };
    const sent = applyPruning(message).tool_calls[0];
    expect(sent.id).toBe('c1');
    expect(sent.function.name).toBe('write_file');
    expect(sent.function.arguments).toMatchObject({
      path: '/a/b.ts',
      limit: 5,
      exact: args.exact,
      content: `[removed from context: ${KEEP_ARGUMENT_CHARS + 1} characters]`,
    });
    expect(sent.function.arguments.list).toMatch(/^\[removed from context/);
    expect(message.tool_calls[0].function.arguments).toBe(args);
  });

  test('string arguments are parsed; unparseable ones are replaced', () => {
    const stub = (args) =>
      applyPruning({ ...asks(call('c', 'f', args)), pruned: { parts: { arguments: 'auto' } } })
        .tool_calls[0].function.arguments;
    expect(stub('{"path":"/a"}')).toEqual({ path: '/a' });
    expect(stub('not json')).toEqual({ removed_from_context: true });
  });

  test('text, thinking and images', () => {
    const sent = applyPruning({
      role: 'assistant',
      content: big(),
      thinking: big(),
      pruned: { parts: { text: 'auto', thinking: 'model' } },
    });
    expect(sent.content).toContain('removed from context');
    expect(sent.thinking).toBeUndefined();
    const image = applyPruning({
      ...result('c1'),
      images: ['abc'],
      pruned: { parts: { result: 'auto' } },
    });
    expect(image.images).toBeUndefined();
    expect(image.content).toContain('automatically');
  });

  test('unmarked messages and arrays are returned as they are', () => {
    const messages = turn('c1');
    expect(applyPruning(messages[0])).toBe(messages[0]);
    expect(materialisePruning(messages)).toBe(messages);
  });
});

describe('planAutoStub', () => {
  const history = (n, name) =>
    Array.from({ length: n }, (_, i) => turn(`c${i}`, big(), name)).flat();

  test('takes the oldest first, only as many as needed', () => {
    const messages = history(6);
    const items = resultItems(messages);
    const used = 20000;
    // Target is 75 % of the trigger: one item's saving is enough.
    const trigger = Math.ceil((used - items[0].savedTokens) / 0.75) + 2;
    const plan = planAutoStub(messages, count, used, trigger);
    expect(plan.items.map((item) => item.id)).toEqual([items[0].id]);
  });

  test('never takes the newest three', () => {
    const messages = history(6);
    const items = resultItems(messages);
    const used = 100_000;
    const freeable = items.slice(0, -AUTO_STUB_KEEP_RECENT).reduce((s, i) => s + i.savedTokens, 0);
    const trigger = Math.ceil((used - freeable) / 0.75) + 2;
    const plan = planAutoStub(messages, count, used, trigger);
    expect(plan.items.map((item) => item.id)).toEqual(items.slice(0, 3).map((item) => item.id));
    expect(plan.savedTokens).toBe(freeable);
  });

  test('is all or nothing when the target cannot be reached', () => {
    expect(planAutoStub(history(6), count, 1_000_000, 1000)).toEqual({
      items: [],
      savedTokens: 0,
    });
    expect(planAutoStub(history(3), count, 9000, 4000).items).toEqual([]);
  });

  test('leaves skills, small results and marked ones alone', () => {
    expect(planAutoStub(history(6, 'load_skill'), count, 20000, 20000).items).toEqual([]);
    const small = Array.from({ length: 6 }, (_, i) => turn(`s${i}`, big('s', 200))).flat();
    expect(planAutoStub(small, count, 20000, 26000).items).toEqual([]);
    const messages = history(6);
    markItems(messages, resultItems(messages).slice(0, 1), 'model');
    const plan = planAutoStub(messages, count, 20000, 22000);
    expect(plan.items.map((item) => item.index)).not.toContain(1);
  });
});

describe('syncPruneMarks', () => {
  const RESULT_BY_MODEL = { result: 'model' };
  const marked = (message, parts = RESULT_BY_MODEL) => ({ ...message, pruned: { parts } });

  test('marks and restores, keeping unchanged messages and arrays', () => {
    const target = turn('c1');
    const next = syncPruneMarks([target[0], marked(target[1])], target);
    expect(next).not.toBe(target);
    expect(next[0]).toBe(target[0]);
    expect(next[1].pruned).toEqual({ parts: { result: 'model' } });
    expect(syncPruneMarks(next, next)).toBe(next);
    const restored = syncPruneMarks(target, next);
    expect(restored[1].pruned).toBeUndefined();
  });

  test('identical messages are matched in order', () => {
    const same = () => result('c1');
    const next = syncPruneMarks([same(), marked(same())], [same(), same()]);
    expect(next.map((message) => Boolean(message.pruned))).toEqual([false, true]);
  });

  test('a message the source does not have keeps its mark', () => {
    const target = [marked(result('other'))];
    expect(syncPruneMarks([result('c1')], target)).toBe(target);
  });

  test('the order parts were marked in does not matter', () => {
    const base = { role: 'assistant', content: 'a', thinking: 'b' };
    const target = [marked(base, { text: 'model', thinking: 'auto' })];
    expect(syncPruneMarks([marked(base, { thinking: 'auto', text: 'model' })], target)).toBe(
      target
    );
  });

  test('calls with no ids are told apart by what they ask for', () => {
    const first = asks(call(undefined, 'write_file', { path: '/1' }));
    const second = asks(call(undefined, 'write_file', { path: '/2' }));
    const next = syncPruneMarks([marked(first, { arguments: 'model' }), second], [second]);
    expect(next[0].pruned).toBeUndefined();
  });

  test('the key survives what saving does: a new id and stripped tokens', () => {
    const live = asks(call('c1', 'write_file', { content: 'a<|endoftext|>b' }));
    const saved = { ...asks(call('c1', 'write_file', { content: 'ab' })), id: 7 };
    expect(messageKey(saved)).toBe(messageKey(live));
  });
});

describe('findPrunedCall', () => {
  const pruned = (messages, source = 'auto') => {
    markItems(messages, resultItems(messages), source);
    return messages;
  };

  test('finds a removed result of the same call', () => {
    const messages = pruned(turn('c1'));
    expect(findPrunedCall(messages, 'read_file', { path: '/c1' })).toBe('auto');
    expect(findPrunedCall(messages, 'read_file', '{"path":"/c1"}')).toBe('auto');
    expect(findPrunedCall(messages, 'read_file', { path: '/other' })).toBeUndefined();
    expect(findPrunedCall(messages, MANAGE_CONTEXT_TOOL, { path: '/c1' })).toBeUndefined();
  });

  test('the latest run of the call decides', () => {
    const messages = [...pruned(turn('c1')), asks(call('c2', 'read_file', { path: '/c1' }))];
    expect(findPrunedCall(messages, 'read_file', { path: '/c1' })).toBe('auto');
    messages.push(result('c2'));
    expect(findPrunedCall(messages, 'read_file', { path: '/c1' })).toBeUndefined();
  });
});

describe('label and dump', () => {
  test('names the parts and who removed them', () => {
    expect(describePruneMark(undefined)).toBeNull();
    expect(describePruneMark({ parts: {} })).toBeNull();
    expect(describePruneMark({ parts: { thinking: 'auto', result: 'model' } })).toBe(
      'Removed from model context: tool result (by the model), thinking (automatically)'
    );
  });

  test('the dump keeps the full content and adds one line', () => {
    const markdown = buildConversationDumpMarkdown({
      currentModel: 'm',
      baseUrl: 'u',
      runtimeNumCtx: null,
      systemPrompt: '',
      messages: [{ ...result('c1', 'THE WHOLE OUTPUT'), pruned: { parts: { result: 'model' } } }],
    });
    expect(markdown).toContain('THE WHOLE OUTPUT');
    expect(markdown.match(/Removed from model context: tool result/g)).toHaveLength(1);
  });
});
