/**
 * Characterisation tests for SSE event routing (src/app/lib/sseRouting.ts).
 *
 * No network, no live server, no React. The router is a pure function, so the
 * exact store actions it produces for every event type can be pinned here.
 *
 * Regression focus: the routing used to live inside the `useChatStream` hook,
 * where it was untestable and where four different events (`approval_request`,
 * `compact`, `done`, `subagent_chunk`) each resolved "which session owns this"
 * by a different rule. These tests pin the action sequence for each event in
 * both the targeted and the untargeted (legacy "whatever is visible") shape,
 * so the ownership rules can be changed deliberately instead of accidentally.
 *
 * `clear_subagent` is the newest of them: the server dropped a sub-agent’s
 * streamed output (its turn failed with a transient provider error and is
 * re-issued), so the client has to drop that turn’s thinking and text
 * (the server names the turn) AND drop the text that is still coalescing for
 * that agent. The sub-agent events carry the id of the call they belong to: it is
 * how the page finds the tool message that holds the trace.
 */

import { describe, expect, test } from '@jest/globals';

import { frameOwner, routeSseEvent } from '../src/app/lib/sseRouting.ts';

const OWNED = { targetSessionId: 7 };
const UNOWNED = {};

/** The action sequence a routing call produced. */
function actionsFor(event, data, ctx = OWNED) {
  return routeSseEvent(event, data, ctx).actions;
}

describe('content deltas', () => {
  test('chunk targets the owning session', () => {
    expect(actionsFor('chunk', { content: 'hello' })).toStrictEqual([
      { type: 'APPLY_ASSISTANT_DELTA', content: 'hello', targetSessionId: 7 },
    ]);
  });

  test('chunk without an owner omits targetSessionId entirely', () => {
    expect(actionsFor('chunk', { content: 'hello' }, UNOWNED)).toStrictEqual([
      { type: 'APPLY_ASSISTANT_DELTA', content: 'hello' },
    ]);
  });

  test('chunk without content produces an empty delta', () => {
    expect(actionsFor('chunk', {}, UNOWNED)).toStrictEqual([{ type: 'APPLY_ASSISTANT_DELTA' }]);
  });

  test('thinking targets the owning session', () => {
    expect(actionsFor('thinking', { content: 'hmm' })).toStrictEqual([
      { type: 'APPLY_ASSISTANT_DELTA', thinking: 'hmm', targetSessionId: 7 },
    ]);
  });

  test('clear_assistant removes the last assistant message', () => {
    expect(actionsFor('clear_assistant', {})).toStrictEqual([
      { type: 'REMOVE_LAST_ASSISTANT', targetSessionId: 7 },
    ]);
  });
});

describe('tool events', () => {
  test('tool_call renders the tool bubble', () => {
    expect(
      actionsFor('tool_call', { name: 'read_file', arguments: { path: 'a.ts' } })
    ).toStrictEqual([
      {
        type: 'ADD_MESSAGE',
        message: {
          role: 'tool',
          content: '🔧 **read_file**\n```json\n{\n  "path": "a.ts"\n}\n```',
          name: 'read_file',
        },
        targetSessionId: 7,
      },
    ]);
  });

  test('tool_call keeps the call id on the card, but NOT as tool_call_id', () => {
    // `tool_call_id` would make the display-only card look like a saved result:
    // it would be sent to the server and saved as a second answer to the call.
    const [action] = actionsFor('tool_call', {
      name: 'run_subagents',
      arguments: {},
      toolCallId: 'call-1',
    });
    expect(action.message.toolCallId).toBe('call-1');
    expect(action.message).not.toHaveProperty('tool_call_id');
  });

  test('tool_result renders the result bubble', () => {
    expect(
      actionsFor('tool_result', { name: 'read_file', result: 'ok', duration: 12 })
    ).toStrictEqual([
      {
        type: 'ADD_MESSAGE',
        message: {
          role: 'tool',
          content: '✅ **read_file** (12ms)\n\n```\nok\n```',
          name: 'read_file',
        },
        targetSessionId: 7,
      },
    ]);
  });

  test('a finished run_subagents batch clears the steer-target toggle of ITS session', () => {
    const actions = actionsFor('tool_result', {
      name: 'run_subagents',
      result: 'done',
      duration: 5,
    });
    expect(actions).toHaveLength(2);
    expect(actions[1]).toStrictEqual({
      type: 'SET_ACTIVE_SUBAGENT',
      agentId: null,
      targetSessionId: 7,
    });
  });

  test('tool_progress appends to the running tool', () => {
    expect(actionsFor('tool_progress', { name: 'read_file', message: 'reading' })).toStrictEqual([
      { type: 'APPEND_TOOL_PROGRESS', name: 'read_file', content: 'reading', targetSessionId: 7 },
    ]);
  });
});

describe('sub-agent events', () => {
  test('subagent_output emits the output with its turn and marks the agent active', () => {
    expect(
      actionsFor('subagent_output', {
        toolCallId: 'call-1',
        agentId: 'research',
        message: 'done',
        turn: 3,
      })
    ).toStrictEqual([
      {
        type: 'SUBAGENT_OUTPUT',
        toolCallId: 'call-1',
        agentId: 'research',
        message: 'done',
        turn: 3,
        targetSessionId: 7,
      },
      { type: 'SET_ACTIVE_SUBAGENT', agentId: 'research', targetSessionId: 7 },
    ]);
  });

  test.each([undefined, -1, 1.5, '2'])(
    'subagent_output with a missing or malformed turn (%p) omits it, so the store uses the latest',
    (turn) => {
      const [action] = actionsFor('subagent_output', {
        toolCallId: 'call-1',
        agentId: 'research',
        message: 'done',
        ...(turn === undefined ? {} : { turn }),
      });
      expect(action).not.toHaveProperty('turn');
    }
  );

  test('subagent_output carries a tone and a tool card when the server names them', () => {
    const [action] = actionsFor('subagent_output', {
      toolCallId: 'call-1',
      agentId: 'research',
      message: 'fetching',
      turn: 2,
      tone: 'warning',
      nestedCallId: '2.0',
    });
    expect(action).toMatchObject({ tone: 'warning', nestedCallId: '2.0' });
  });

  test.each([['loud'], [3], [null]])('an unknown tone (%p) is left out', (tone) => {
    const [action] = actionsFor('subagent_output', {
      toolCallId: 'call-1',
      agentId: 'research',
      message: 'x',
      tone,
    });
    expect(action).not.toHaveProperty('tone');
  });

  test('subagent_tool_call adds a card and marks the agent active', () => {
    expect(
      actionsFor('subagent_tool_call', {
        toolCallId: 'call-1',
        agentId: 'research',
        turn: 2,
        nestedCallId: '2.0',
        name: 'web_search',
        arguments: '{"q":1}',
      })
    ).toStrictEqual([
      {
        type: 'SUBAGENT_TOOL_CALL',
        toolCallId: 'call-1',
        agentId: 'research',
        nestedCallId: '2.0',
        name: 'web_search',
        arguments: '{"q":1}',
        turn: 2,
        targetSessionId: 7,
      },
      { type: 'SET_ACTIVE_SUBAGENT', agentId: 'research', targetSessionId: 7 },
    ]);
  });

  test('subagent_tool_call with no card key adds no card', () => {
    const actions = actionsFor('subagent_tool_call', {
      toolCallId: 'call-1',
      agentId: 'research',
      name: 'web_search',
    });
    expect(actions.map((action) => action.type)).toStrictEqual(['SET_ACTIVE_SUBAGENT']);
  });

  test('subagent_final marks the report’s turn; a malformed turn marks nothing (Phase 3)', () => {
    expect(
      actionsFor('subagent_final', { toolCallId: 'call-1', agentId: 'research', turn: 3 })
    ).toStrictEqual([
      {
        type: 'SUBAGENT_FINAL',
        toolCallId: 'call-1',
        agentId: 'research',
        turn: 3,
        targetSessionId: 7,
      },
    ]);
    expect(
      actionsFor('subagent_final', { toolCallId: 'call-1', agentId: 'research', turn: 'x' })
    ).toStrictEqual([]);
  });

  test('subagent_tool_result sets the result; a malformed one is ignored', () => {
    const [good] = actionsFor('subagent_tool_result', {
      toolCallId: 'call-1',
      agentId: 'research',
      nestedCallId: '2.0',
      result: { text: 'found', isError: true, images: 2 },
    });
    expect(good).toStrictEqual({
      type: 'SUBAGENT_TOOL_RESULT',
      toolCallId: 'call-1',
      agentId: 'research',
      nestedCallId: '2.0',
      result: { text: 'found', isError: true, images: 2 },
      targetSessionId: 7,
    });
    const bad = actionsFor('subagent_tool_result', {
      toolCallId: 'call-1',
      agentId: 'research',
      nestedCallId: '2.0',
      result: { isError: true },
    });
    expect(bad.map((action) => action.type)).toStrictEqual(['SET_ACTIVE_SUBAGENT']);
  });

  test('subagent_context is dispatched at once to the owning session', () => {
    const outcome = routeSseEvent(
      'subagent_context',
      {
        toolCallId: 'call-1',
        agentId: 'research',
        usedTokens: 1200,
        windowTokens: 8192,
        compactAtTokens: 6144,
      },
      OWNED
    );
    expect(outcome).toStrictEqual({
      actions: [
        {
          type: 'SUBAGENT_CONTEXT',
          toolCallId: 'call-1',
          agentId: 'research',
          usage: { usedTokens: 1200, windowTokens: 8192, compactAtTokens: 6144 },
          targetSessionId: 7,
        },
      ],
    });
  });

  test('subagent_context reads a malformed number as 0', () => {
    const [action] = actionsFor(
      'subagent_context',
      { toolCallId: 'call-1', agentId: 'research', usedTokens: 'x', windowTokens: -5 },
      UNOWNED
    );
    expect(action).toStrictEqual({
      type: 'SUBAGENT_CONTEXT',
      toolCallId: 'call-1',
      agentId: 'research',
      usage: { usedTokens: 0, windowTokens: 0, compactAtTokens: 0 },
    });
  });

  test('subagent_chunk is handed back for coalescing, with its kind and turn', () => {
    const outcome = routeSseEvent(
      'subagent_chunk',
      { toolCallId: 'call-1', agentId: 'research', type: 'thinking', text: 'part', turn: 2 },
      {
        targetSessionId: 7,
        subagentOwner: 9,
      }
    );
    expect(outcome.actions).toStrictEqual([
      { type: 'SET_ACTIVE_SUBAGENT', agentId: 'research', targetSessionId: 9 },
    ]);
    expect(outcome.subagentChunk).toStrictEqual({
      toolCallId: 'call-1',
      agentId: 'research',
      type: 'thinking',
      turn: 2,
      text: 'part',
      owner: 9,
    });
  });

  test('subagent_chunk without an owner, a kind or a turn: reply text, no turn, no owner', () => {
    const outcome = routeSseEvent(
      'subagent_chunk',
      { toolCallId: 'call-1', agentId: 'research', text: 'part' },
      {
        targetSessionId: 7,
      }
    );
    expect(outcome.subagentChunk).toStrictEqual({
      toolCallId: 'call-1',
      agentId: 'research',
      type: 'content',
      text: 'part',
    });
  });

  test('clear_subagent names the failed turn to drop', () => {
    // A sub-agent’s turn that failed with a transient provider error is
    // re-issued, so the thinking and text the failed turn streamed have to go
    // — and only that turn. The server names it.
    expect(
      actionsFor('clear_subagent', { toolCallId: 'call-1', agentId: 'research', dropTurn: 2 })
    ).toStrictEqual([
      {
        type: 'CLEAR_SUBAGENT_CONTENT',
        toolCallId: 'call-1',
        agentId: 'research',
        dropTurn: 2,
        targetSessionId: 7,
      },
      { type: 'SET_ACTIVE_SUBAGENT', agentId: 'research', targetSessionId: 7 },
    ]);
  });

  test('clear_subagent without an owner omits targetSessionId entirely', () => {
    expect(
      actionsFor(
        'clear_subagent',
        { toolCallId: 'call-1', agentId: 'research', dropTurn: 2 },
        UNOWNED
      )
    ).toStrictEqual([
      {
        type: 'CLEAR_SUBAGENT_CONTENT',
        toolCallId: 'call-1',
        agentId: 'research',
        dropTurn: 2,
      },
      { type: 'SET_ACTIVE_SUBAGENT', agentId: 'research' },
    ]);
  });

  test('clear_subagent with no usable turn (an older server) changes no trace', () => {
    // The older frame carried the remaining text instead of a turn; guessing
    // which steps to drop could remove text that should stay.
    expect(
      actionsFor('clear_subagent', { toolCallId: 'call-1', agentId: 'research', content: 'KEPT' })
    ).toStrictEqual([{ type: 'SET_ACTIVE_SUBAGENT', agentId: 'research', targetSessionId: 7 }]);
  });

  test('clear_subagent reports the cleared agent so the caller can drop its buffer', () => {
    // The caller owns the coalescing buffer: the store action alone would
    // leave the failed attempt’s pending text to be flushed AFTER the clear.
    // The buffer is keyed by the call too, so the call id comes back with it.
    const outcome = routeSseEvent(
      'clear_subagent',
      { toolCallId: 'call-1', agentId: 'research', dropTurn: 2 },
      OWNED
    );
    expect(outcome.clearedSubagent).toStrictEqual({ toolCallId: 'call-1', agentId: 'research' });
  });
});

describe('approvals', () => {
  test('approval_request routes to the approval owner', () => {
    expect(
      actionsFor(
        'approval_request',
        { requestId: 'r1', toolName: 'run_command', args: { command: 'ls' } },
        { targetSessionId: 7, approvalOwner: 9 }
      )
    ).toStrictEqual([
      {
        type: 'SHOW_APPROVAL',
        command: { name: 'run_command', args: { command: 'ls' } },
        requestId: 'r1',
        targetSessionId: 9,
      },
    ]);
  });

  test('approval_request without an owner stays on the visible session', () => {
    const [action] = actionsFor(
      'approval_request',
      { requestId: 'r1', toolName: 'run_command', args: {} },
      { targetSessionId: 7 }
    );
    expect('targetSessionId' in action).toBe(false);
  });
});

describe('status', () => {
  test('status with tokens updates the stats and the live rate', () => {
    expect(actionsFor('status', { tokensUsed: 120, tokenLimit: 4096, tps: 30 })).toStrictEqual([
      {
        type: 'SET_TOKEN_STATS',
        stats: {
          totalTokens: 120,
          tokenLimit: 4096,
          promptEvalCount: 0,
          evalCount: 120,
          isEstimated: false,
        },
        targetSessionId: 7,
      },
      { type: 'SET_CURRENT_TPS', tps: 30, targetSessionId: 7 },
    ]);
  });

  test('a status without a model maximum says nothing about it; an explicit null says "none"', () => {
    const stats = (data) => actionsFor('status', data)[0].stats;
    expect('modelContextLimit' in stats({ tokensUsed: 1, tokenLimit: 4096 })).toBeFalsy();
    expect(
      stats({ tokensUsed: 1, tokenLimit: 4096, modelContextLimit: null }).modelContextLimit
    ).toBeNull();
    expect(
      stats({ tokensUsed: 1, tokenLimit: 4096, modelContextLimit: 8192 }).modelContextLimit
    ).toBe(8192);
  });

  test('status without tokens leaves the stats alone', () => {
    expect(actionsFor('status', { tps: 12 })).toStrictEqual([
      { type: 'SET_CURRENT_TPS', tps: 12, targetSessionId: 7 },
    ]);
  });

  test('vision_unsupported marks the model as not vision capable', () => {
    expect(actionsFor('status', { phase: 'vision_unsupported' })).toStrictEqual([
      { type: 'SET_VISION_STATE', state: 'unsupported' },
    ]);
  });

  test('model_switched clears the pending switch of ITS session and re-asks about vision', () => {
    expect(actionsFor('status', { phase: 'model_switched' })).toStrictEqual([
      { type: 'SET_MODEL_SWITCH_PENDING', sessionId: 7, pending: false },
      { type: 'SET_VISION_STATE', state: 'unknown' },
    ]);
  });

  test('model_switched with no owning session clears no session’s pending switch', () => {
    expect(actionsFor('status', { phase: 'model_switched' }, UNOWNED)).toStrictEqual([
      { type: 'SET_VISION_STATE', state: 'unknown' },
    ]);
  });

  test('a refused model switch clears the pending switch of ITS session and reports the reason', () => {
    // A refusal must never look like a successful switch: `model_switched`
    // is the only "the swap landed" signal, and nothing else would clear
    // the pending flag.
    const actions = actionsFor('status', {
      phase: 'model_switch_refused',
      reason: 'The provider "NVIDIA" does not serve the model "beam".',
    });
    expect(actions[0]).toStrictEqual({
      type: 'SET_MODEL_SWITCH_PENDING',
      sessionId: 7,
      pending: false,
    });
    expect(actions[1].type).toBe('SET_ERROR');
    expect(actions[1].error).toMatch(/does not serve the model "beam"/);
    // and it says what the refusal MEANS
    expect(actions[1].error).toMatch(/keeps the model and the compaction it has/);
  });

  test('a refusal does not promise the saved selection applies next turn, and names the running model', () => {
    // The pickers save the selection BEFORE asking the running turn to
    // switch, so after a refusal the status bar shows the saved model while
    // the turn runs on another. The next turn is checked against the saved
    // selection and is likely refused for the same reason.
    const actions = actionsFor('status', {
      phase: 'model_switch_refused',
      reason: 'nope',
      model: 'old-model',
    });
    const message = actions[1].error;
    expect(message).not.toMatch(/applies from the next turn/);
    expect(message).toMatch(/"old-model"/);
    expect(message).toMatch(/saved/);
    expect(message).toMatch(/likely to be refused/);
  });

  test('a refused model switch with no owning session reports the error without touching a session', () => {
    const actions = actionsFor(
      'status',
      { phase: 'model_switch_refused', reason: 'nope' },
      UNOWNED
    );
    expect(actions).toHaveLength(1);
    expect(actions[0].type).toBe('SET_ERROR');
    expect(actions[0].error).toMatch(/nope/);
  });

  test('a refused model switch without a reason still says something', () => {
    const actions = actionsFor('status', { phase: 'model_switch_refused' });
    expect(actions[1].type).toBe('SET_ERROR');
    expect(actions[1].error).toMatch(/refused/i);
  });

  test('a refused model switch does not fail the turn', () => {
    // The turn is still running - it simply kept the model it had - so the
    // turn must not be marked failed and the t/s read-out must stay.
    const outcome = routeSseEvent(
      'status',
      { phase: 'model_switch_refused', reason: 'nope' },
      OWNED
    );
    expect(outcome.markFailed).toBeUndefined();
    expect(outcome.clearTps).toBeUndefined();
    // AND it did produce actions - otherwise the two assertions above would
    // hold trivially on a router that knows nothing about the phase.
    expect(outcome.actions.length).toBeGreaterThan(0);
  });

  test('steer_applied echoes the held draft and releases it', () => {
    expect(
      actionsFor(
        'status',
        { phase: 'steer_applied', steerId: 'draft-1' },
        { targetSessionId: 7, pendingSteerDraft: { id: 'draft-1', text: 'go on' } }
      )
    ).toStrictEqual([
      {
        type: 'ADD_MESSAGE',
        message: { role: 'user', content: 'go on' },
        targetSessionId: 7,
      },
      { type: 'RELEASE_STEER_DRAFT', sessionId: 7, id: 'draft-1' },
    ]);
  });

  test('steer_applied without an owning session releases nothing', () => {
    // The draft is looked up by the owning session, so a frame that names no
    // session can neither match nor release one.
    expect(
      actionsFor(
        'status',
        { phase: 'steer_applied', steerId: 'draft-1' },
        { pendingSteerDraft: { id: 'draft-1', text: 'go on' } }
      )
    ).toStrictEqual([]);
  });

  test('steer_applied for a different draft is ignored', () => {
    expect(
      actionsFor(
        'status',
        { phase: 'steer_applied', steerId: 'draft-2' },
        { targetSessionId: 7, pendingSteerDraft: { id: 'draft-1', text: 'go on' } }
      )
    ).toStrictEqual([]);
  });
});

describe('compaction', () => {
  test('compact_progress reports the phase', () => {
    expect(actionsFor('compact_progress', { message: 'compacting' })).toStrictEqual([
      { type: 'COMPACT_PROGRESS', message: 'compacting', targetSessionId: 7 },
    ]);
  });

  test('compact clears the phase and applies the new history to the owner', () => {
    expect(
      actionsFor(
        'compact',
        {
          messages: [{ role: 'assistant', content: 'short' }],
          stats: { oldTokenCount: 500, newTokenCount: 100 },
          tokenLimit: 4096,
        },
        { targetSessionId: 7, compactOwner: 9 }
      )
    ).toStrictEqual([
      { type: 'CLEAR_COMPACT_PROGRESS', targetSessionId: 7 },
      {
        type: 'SET_MESSAGES',
        messages: [{ role: 'assistant', content: 'short' }],
        targetSessionId: 9,
      },
      {
        type: 'SET_TOKEN_STATS',
        stats: {
          promptEvalCount: 100,
          evalCount: 0,
          totalTokens: 100,
          tokenLimit: 4096,
          // Compaction clears the stored breakdown (its Messages slice is
          // stale); the popover shows its degraded state until the next turn.
          contextBreakdown: null,
        },
        targetSessionId: 9,
      },
      {
        type: 'ADD_MESSAGE',
        message: {
          role: 'system',
          content: '⚡ Conversation auto-compacted: 500 → 100 tokens (~80% smaller).',
        },
        targetSessionId: 9,
      },
    ]);
  });

  test('compact reports a result that is still over the window in a second bubble', () => {
    // The receipt comes from one pure formatter (`formatCompactionReceipt`) on
    // both the manual and the automatic path; this pins the automatic path's
    // WARNING, which used to be missing entirely — a compaction that succeeded
    // and still did not make room is the one outcome the user has to act on.
    const actions = actionsFor(
      'compact',
      {
        messages: [{ role: 'assistant', content: 'short' }],
        stats: { oldTokenCount: 100000, newTokenCount: 90000 },
        tokenLimit: 65536,
      },
      { targetSessionId: 7, compactOwner: 9 }
    );
    expect(actions.slice(-2)).toStrictEqual([
      {
        type: 'ADD_MESSAGE',
        message: {
          role: 'system',
          content: '⚡ Conversation auto-compacted: 100,000 → 90,000 tokens (~10% smaller).',
        },
        targetSessionId: 9,
      },
      {
        type: 'ADD_MESSAGE',
        message: {
          role: 'system',
          content:
            '⚠️ The compacted history is still over the context window (90,000 of 65,536 tokens, estimated). The next turn may fail.',
        },
        targetSessionId: 9,
      },
    ]);
  });

  test('compact with no stats still says something and clears the token stats', () => {
    const actions = actionsFor(
      'compact',
      { messages: [] },
      { targetSessionId: 7, compactOwner: 9 }
    );
    expect(actions[2]).toStrictEqual({ type: 'CLEAR_TOKEN_STATS', targetSessionId: 9 });
    expect(actions[3]).toStrictEqual({
      type: 'ADD_MESSAGE',
      message: { role: 'system', content: '⚡ Conversation auto-compacted.' },
      targetSessionId: 9,
    });
  });
});

describe('a compaction that failed', () => {
  // The owner's screenshot: "Tool distillation is capped at 8 model call(s) …" was
  // on the status bar while the model streamed and a sub-agent ran. The server
  // awaits a compaction before the next model call; what was wrong is that a
  // FAILED compaction sends no `compact`, the only event that cleared those lines.
  test('compact_failed clears the progress lines and says it failed, with the reason', () => {
    expect(
      actionsFor('status', { phase: 'compact_failed', reason: 'prompt is too long' })
    ).toStrictEqual([
      { type: 'CLEAR_COMPACT_PROGRESS', targetSessionId: 7 },
      {
        type: 'ADD_MESSAGE',
        message: {
          role: 'system',
          content:
            '⚠️ Automatic compaction failed: prompt is too long. The history was left as it was and the turn is continuing.',
        },
        targetSessionId: 7,
      },
    ]);
  });

  test('compact_failed without a reason still says so, and without an owner omits the target', () => {
    const actions = actionsFor('status', { phase: 'compact_failed' }, UNOWNED);
    expect(actions[0]).toStrictEqual({ type: 'CLEAR_COMPACT_PROGRESS' });
    expect(actions[1].message.content).toBe(
      '⚠️ Automatic compaction failed. The history was left as it was and the turn is continuing.'
    );
    expect(actions[1]).not.toHaveProperty('targetSessionId');
  });

  test('a model call starting clears the progress lines of any compaction before it', () => {
    expect(actionsFor('status', { phase: 'thinking' })).toStrictEqual([
      { type: 'CLEAR_COMPACT_PROGRESS', targetSessionId: 7 },
    ]);
  });

  test('the compacting status itself clears nothing', () => {
    expect(actionsFor('status', { phase: 'compacting' })).toStrictEqual([]);
  });
});

describe('terminal events', () => {
  test('done applies the final stats and the reason, and clears the live rate', () => {
    const outcome = routeSseEvent(
      'done',
      { doneReason: 'length', tokenStats: { totalTokens: 10 } },
      { targetSessionId: 7, doneOwner: 9 }
    );
    expect(outcome.actions).toStrictEqual([
      { type: 'SET_TOKEN_STATS', stats: { totalTokens: 10 }, targetSessionId: 7 },
      { type: 'SET_MODEL_SWITCH_PENDING', sessionId: 9, pending: false },
      { type: 'SET_DONE_REASON', reason: 'length', targetSessionId: 9 },
    ]);
    expect(outcome.clearTps).toBe(true);
  });

  test('done with an unknown reason is normalised', () => {
    const outcome = routeSseEvent(
      'done',
      { doneReason: 'nonsense' },
      { targetSessionId: 7, doneOwner: 9 }
    );
    expect(outcome.actions).toStrictEqual([
      { type: 'SET_MODEL_SWITCH_PENDING', sessionId: 9, pending: false },
      { type: 'SET_DONE_REASON', reason: 'unknown', targetSessionId: 9 },
    ]);
  });

  test("done's reason follows the done owner, not the general target", () => {
    // The reason is applied to the session that owns the turn. When the turn
    // is replayed there is no owner, so the action stays untargeted and lands
    // on whichever session is visible — the historical behaviour.
    const replayed = routeSseEvent('done', { doneReason: 'stop' }, { targetSessionId: 7 });
    expect(replayed.actions).toStrictEqual([{ type: 'SET_DONE_REASON', reason: 'stop' }]);
  });

  test('error marks the turn failed and clears the live rate', () => {
    const outcome = routeSseEvent('error', { message: 'boom' }, { targetSessionId: 7 });
    expect(outcome.actions).toStrictEqual([
      { type: 'SET_MODEL_SWITCH_PENDING', sessionId: 7, pending: false },
      { type: 'SET_ERROR', error: 'boom', targetSessionId: 7 },
    ]);
    expect(outcome.markFailed).toBe(true);
    expect(outcome.clearTps).toBe(true);
  });

  test('an error whose session is gone is not marked as failed', () => {
    // There is nothing to retry into — the session was deleted — so the turn
    // must not keep its retry payload.
    const outcome = routeSseEvent(
      'error',
      {
        message: 'Session not found. It may have been deleted in another tab.',
        sessionMissing: true,
      },
      { targetSessionId: 7 }
    );
    expect(outcome.markFailed).toBe(false);
    expect(outcome.actions).toStrictEqual([
      { type: 'SET_MODEL_SWITCH_PENDING', sessionId: 7, pending: false },
      {
        type: 'SET_ERROR',
        error: 'Session not found. It may have been deleted in another tab.',
        targetSessionId: 7,
      },
    ]);
  });

  test('the end of a turn releases a model switch that never found a tool step to land on (A13)', () => {
    // A switch asked for while the FINAL answer streams is never applied to
    // this turn: no refusal and no confirmation follows it. The badge must not
    // wait for the end-of-turn database reload before it goes.
    const done = routeSseEvent(
      'done',
      { doneReason: 'stop' },
      { targetSessionId: 7, doneOwner: 9 }
    );
    expect(done.actions).toContainEqual({
      type: 'SET_MODEL_SWITCH_PENDING',
      sessionId: 9,
      pending: false,
    });
    const failed = routeSseEvent('error', { message: 'boom' }, { targetSessionId: 7 });
    expect(failed.actions).toContainEqual({
      type: 'SET_MODEL_SWITCH_PENDING',
      sessionId: 7,
      pending: false,
    });
  });

  test('a done with no owner touches no session’s switch state', () => {
    const ownerless = routeSseEvent('done', { doneReason: 'stop' }, { targetSessionId: 7 });
    expect(ownerless.actions.some((a) => a.type === 'SET_MODEL_SWITCH_PENDING')).toBe(false);
  });

  test('an ordinary error still marks the turn as failed', () => {
    const outcome = routeSseEvent('error', { message: 'boom' }, { targetSessionId: 7 });
    expect(outcome.markFailed).toBe(true);
  });

  test('a done event keeps the end-of-turn rates', () => {
    // The server's authoritative rates arrive with `done`; only the live
    // read-out is cleared, so the numbers survive the turn.
    const outcome = routeSseEvent('done', { doneReason: 'stop' }, { targetSessionId: 7 });
    expect(outcome.clearTps).toBe(true);
    expect(outcome.clearRates).toBeUndefined();
  });

  test('an error clears the end-of-turn rates as well', () => {
    // A failed turn must not leave the previous turn's rate on screen.
    const outcome = routeSseEvent('error', { message: 'boom' }, { targetSessionId: 7 });
    expect(outcome.clearTps).toBe(true);
    expect(outcome.clearRates).toBe(true);
  });

  test('write_error prefixes the message and marks the turn failed', () => {
    const outcome = routeSseEvent('write_error', { message: 'disk full' }, { targetSessionId: 7 });
    expect(outcome.actions).toStrictEqual([
      {
        type: 'SET_ERROR',
        error: 'Failed to save message to database: disk full',
        targetSessionId: 7,
      },
    ]);
    expect(outcome.markFailed).toBe(true);
  });

  test('an unknown event produces no actions', () => {
    expect(actionsFor('something_else', { content: 'x' })).toStrictEqual([]);
  });
});

describe('frame ownership', () => {
  test("the server's session id wins over the client's record", () => {
    expect(frameOwner(7, 3)).toBe(7);
  });

  test('a frame without a session id falls back to the client record', () => {
    expect(frameOwner(null, 3)).toBe(3);
    expect(frameOwner(undefined, 3)).toBe(3);
  });

  test('a frame without a session id and without a fallback has no owner', () => {
    expect(frameOwner(null, undefined)).toBeUndefined();
  });
});
