import { describe, expect, test } from '@jest/globals';

const { ContextPruning } = await import('../src/services/contextPruningController.ts');

const BIG = 'alpha beta gamma delta '.repeat(400);

function setup(provider = 'ollama') {
  const messages = [
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: '',
      thinking: BIG,
      tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: { path: '/a' } } }],
    },
    { role: 'tool', content: BIG, tool_call_id: 'c1' },
  ];
  const events = [];
  let changes = 0;
  const pruning = new ContextPruning({
    messages: () => messages,
    model: () => 'test-model',
    usedTokens: () => 10_000,
    record: (event) => events.push(event),
    identity: () => ({ provider }),
    onChange: () => {
      changes += 1;
    },
  });
  const idOf = (part) =>
    new RegExp(`(\\d+\\.${part}-\\w+) \\|`).exec(pruning.execute({ action: 'list' }))?.[1];
  return { messages, events, pruning, idOf, changes: () => changes };
}

describe('manage_context', () => {
  test('prunes, then restores, logging both', () => {
    const { messages, events, pruning, idOf, changes } = setup();
    const id = idOf('result');

    expect(pruning.execute({ action: 'prune', ids: [id] })).toContain('Removed 1 item');
    expect(messages[2].pruned).toEqual({ parts: { result: 'model' } });
    expect(messages[2].content).toBe(BIG);
    // Ids are accepted as a JSON string too.
    expect(pruning.execute({ action: 'restore', ids: JSON.stringify([id]) })).toContain('Restored');
    expect(messages[2].pruned).toBeUndefined();
    expect(events.map((event) => event.event)).toEqual(['list', 'prune', 'restore']);
    expect(pruning.stats).toMatchObject({ modelPrunes: 1, savedTokens: 0 });
    expect(changes()).toBe(2);
  });

  test('refuses an unknown id and an unknown action, changing nothing', () => {
    const { messages, events, pruning, changes } = setup();

    expect(pruning.execute({ action: 'prune', ids: ['9.result-0000'] })).toContain('Nothing was');
    expect(pruning.execute({ action: 'delete' })).toContain('[Error');
    expect(messages.some((message) => message.pruned)).toBe(false);
    expect(events.map((event) => event.event)).toEqual(['refused']);
    expect(changes()).toBe(0);
  });

  test('logs a repeat of a call whose result was removed', () => {
    const { events, pruning, idOf } = setup();
    pruning.noteCall('read_file', { path: '/a' });
    expect(events).toEqual([]);

    pruning.execute({ action: 'prune', ids: [idOf('result')] });
    pruning.noteCall('read_file', { path: '/a' });
    pruning.noteCall('read_file', { path: '/b' });

    expect(events.filter((event) => event.event === 'refetch')).toEqual([
      expect.objectContaining({ source: 'model', detail: { tool: 'read_file' } }),
    ]);
  });

  test('offers thinking only where the provider is sent it', () => {
    expect(setup('ollama').idOf('thinking')).toBeDefined();
    expect(setup('openai-compatible').idOf('thinking')).toBeUndefined();
  });
});
