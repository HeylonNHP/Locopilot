/** history.ts creates the saved-runs table, and deleting a conversation removes its runs. */

import { afterAll, describe, expect, test } from '@jest/globals';

import { enterScratchCwd } from './helpers/fakeOllama.mjs';

const scratch = enterScratchCwd('locopilot-subagent-run-store');
const { createSession, deleteSession, getSubagentRunStore } =
  await import('../src/services/history.ts');

afterAll(() => scratch.leave());

describe('the real database', () => {
  test('a conversation delete cascades to its saved runs', () => {
    const sessionId = createSession('t', {
      model: 'm',
      providerId: null,
      compaction: { kind: 'inherit-default' },
      reasoningEffort: null,
      compactionReasoningEffort: null,
    });
    const store = getSubagentRunStore();
    expect(store).not.toBeNull();
    const handle = store.create({ sessionId, parentToolCallId: 'c', agentId: 'a' });
    expect(store.get(handle, sessionId)).not.toBeNull();
    deleteSession(sessionId);
    expect(store.get(handle, sessionId)).toBeNull();
  });
});
