/**
 * Tests for the chat store's per-session routing (src/app/lib/chatStore.ts).
 *
 * No network, no server, no React: the reducer is a pure function.
 *
 * Regression focus: every per-session action routes through `applyToSession`
 * so it lands in the right session's slot — except SET_MESSAGES, which used
 * to be dropped for any session that was not on screen. That made a turn
 * that finished in the background never reconcile its transcript. The rules
 * are now:
 *
 *   - the session on screen gets the top-level fields;
 *   - another session gets its own slot, and the visible one is untouched;
 *   - the placeholder (-1) is the visible transcript only while no session is
 *     selected, and is never written into `newSessionState` (which would leak
 *     the copy into whatever chat is started next).
 *
 * The sub-agent traces are covered too. A trace lives on the tool message of
 * the CALL that started the agent (`subagentTraces`), found by the call id, so
 * an agent id that comes back in a later call starts a trace of its own.
 * A trace is a list of steps (src/services/subagentSteps.ts).
 * `CLEAR_SUBAGENT_CONTENT` drops the thinking and text of ONE turn of one
 * agent (the failed turn the server names) and leaves the agent's other turns,
 * its notices and every other agent's trace alone.
 */

import { describe, expect, test } from '@jest/globals';
import fs from 'node:fs';

import {
  chatReducer,
  hasLiveTranscript,
  initialState,
  releaseIdleTranscripts,
} from '../src/app/lib/chatStore.ts';
import { routeSseEvent } from '../src/app/lib/sseRouting.ts';
import { createBatchedDispatcher } from '../src/app/lib/updateBatcher.ts';
import { SubagentTraceBook } from '../src/services/subagentTraces.ts';
import { createFakeClock } from './helpers/fakeClock.mjs';

const message = (content, id = 'm1') => ({ role: 'assistant', content, id });

/** The live 🔧 card of a `run_subagents` call: what the sub-agent events attach to. */
const callCard = (toolCallId, subagentTraces) => ({
  role: 'tool',
  content: '🔧 **run_subagents**',
  name: 'run_subagents',
  toolCallId,
  ...(subagentTraces === undefined ? {} : { subagentTraces }),
});

/** One agent's trace: a single reply-text step. */
const trace = (agentId, text, turn = 1) => ({ agentId, steps: [{ kind: 'text', turn, text }] });

/** A sub-agent chunk action (reply text unless `chunkType` says otherwise). */
const chunkAction = (fields) => ({
  type: 'SUBAGENT_CHUNK',
  toolCallId: 'call-1',
  agentId: 'research',
  chunkType: 'content',
  turn: 1,
  ...fields,
});

/** The store action the stream hook dispatches for a coalesced chunk. */
const chunkFromOutcome = ({ owner: _owner, type, ...piece }, owner) => ({
  type: 'SUBAGENT_CHUNK',
  ...piece,
  chunkType: type,
  targetSessionId: owner,
});

/** A state with a session selected and one other session's slot present. */
function stateWithSessions() {
  let state = initialState;
  state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 5 });
  state = chatReducer(state, { type: 'START_STREAMING', sessionId: 5 });
  state = chatReducer(state, { type: 'ADD_MESSAGE', message: message('visible') });
  // An off-screen conversation holds a transcript only while its turn runs.
  state = chatReducer(state, { type: 'START_STREAMING', sessionId: 9 });
  state = chatReducer(state, {
    type: 'ADD_MESSAGE',
    message: message('for nine'),
    targetSessionId: 9,
  });
  return state;
}

/** A state with one call card on screen, holding the traces of two different agents. */
function stateWithTraces() {
  const state = chatReducer(initialState, { type: 'SET_CURRENT_SESSION', id: 5 });
  return chatReducer(state, {
    type: 'ADD_MESSAGE',
    message: callCard('call-1', [
      trace('research', 'PARTIAL-ANSWER'),
      trace('writer', 'other agent'),
    ]),
  });
}

/** The traces of the (only) call card of a state. */
const tracesOf = (state) => state.messages.at(-1).subagentTraces;

describe('SET_MESSAGES', () => {
  test('a copy for the session on screen replaces its transcript', () => {
    const state = chatReducer(stateWithSessions(), {
      type: 'SET_MESSAGES',
      messages: [message('fresh')],
      targetSessionId: 5,
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].content).toBe('fresh');
  });

  test('a copy for another session lands in that session slot', () => {
    const state = chatReducer(stateWithSessions(), {
      type: 'SET_MESSAGES',
      messages: [message('for nine')],
      targetSessionId: 9,
    });
    const slot = state.sessionStates.get(9);
    expect(slot?.messages).toHaveLength(1);
    expect(slot?.messages[0].content).toBe('for nine');
  });

  test('a copy for another session leaves the visible one untouched', () => {
    const before = stateWithSessions();
    const state = chatReducer(before, {
      type: 'SET_MESSAGES',
      messages: [message('for nine')],
      targetSessionId: 9,
    });
    expect(state.messages.length).toBe(before.messages.length);
    expect(state.messages[0].content).toBe(before.messages[0].content);
  });

  test('the placeholder copy is the visible transcript while no session is selected', () => {
    const state = chatReducer(initialState, {
      type: 'SET_MESSAGES',
      messages: [message('for the new chat')],
      targetSessionId: -1,
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].content).toBe('for the new chat');
  });

  test('the placeholder copy is dropped when a real session is selected', () => {
    const state = chatReducer(stateWithSessions(), {
      type: 'SET_MESSAGES',
      messages: [message('for the new chat')],
      targetSessionId: -1,
    });
    // It must not reach newSessionState, which the next "New chat" would
    // render as that chat's transcript.
    expect(state.newSessionState.messages).toHaveLength(0);
    expect(state.messages[0].content).toBe('visible');
  });

  test('an empty copy does not wipe a streaming session', () => {
    const before = stateWithSessions();
    const state = chatReducer(before, {
      type: 'SET_MESSAGES',
      messages: [],
      targetSessionId: 5,
    });
    expect(state.messages.length).toBe(before.messages.length);
  });

  test('an empty copy is applied when the session is not streaming', () => {
    const streaming = stateWithSessions();
    const idle = chatReducer(streaming, { type: 'STOP_STREAMING', sessionId: 5 });
    const state = chatReducer(idle, {
      type: 'SET_MESSAGES',
      messages: [],
      targetSessionId: 5,
    });
    expect(state.messages).toHaveLength(0);
  });
});

describe('RENAME_STREAMING', () => {
  test('renaming a streaming session moves it in one step', () => {
    let state = chatReducer(initialState, { type: 'START_STREAMING', sessionId: -1 });
    state = chatReducer(state, {
      type: 'RENAME_STREAMING',
      fromSessionId: -1,
      toSessionId: 42,
    });
    expect(state.streamingSessions.has(-1)).toBe(false);
    expect(state.streamingSessions.has(42)).toBe(true);
    expect(state.streamingSessions.size).toBe(1);
  });

  test('renaming does not clear the steer state or the pending model switch', () => {
    let state = chatReducer(initialState, { type: 'START_STREAMING', sessionId: -1 });
    state = chatReducer(state, {
      type: 'SET_CONFIG',
      config: { activeSubagentId: 'research' },
    });
    state = chatReducer(state, { type: 'SET_MODEL_SWITCH_PENDING', sessionId: 42, pending: true });
    state = chatReducer(state, {
      type: 'ADD_STEER_DRAFT',
      sessionId: 42,
      draft: { id: 'd1', text: 'go on', target: 'main', copiesAtSend: 0 },
    });
    state = chatReducer(state, {
      type: 'RENAME_STREAMING',
      fromSessionId: -1,
      toSessionId: 42,
    });
    // A STOP followed by a START would leave the set momentarily empty; the
    // rename must leave all of this alone.
    expect(state.activeSubagentId).toBe('research');
    expect(state.modelSwitchPendingSessions.has(42)).toBe(true);
    expect(state.steerDrafts.get(42)?.[0]?.id).toBe('d1');
  });
});

describe('CLEAR_SUBAGENT_CONTENT', () => {
  // A sub-agent's turn that failed with a transient provider error is
  // re-issued, so the thinking and text the failed turn streamed have to go —
  // while the agent's EARLIER turns, and the failed turn's notices, stay. The
  // server names the turn; the store drops it with the server's own rule.
  const twoTurns = (agentId = 'research') => ({
    agentId,
    steps: [
      { kind: 'text', turn: 1, text: 'EARLIER-TURN-TEXT' },
      { kind: 'notice', turn: 2, text: '⚡ compacting', tone: 'info' },
      { kind: 'thinking', turn: 2, text: 'failed thought' },
      { kind: 'text', turn: 2, text: 'FAILED-TEXT' },
    ],
  });
  const afterDrop = (agentId = 'research') => ({
    agentId,
    steps: [
      { kind: 'text', turn: 1, text: 'EARLIER-TURN-TEXT' },
      { kind: 'notice', turn: 2, text: '⚡ compacting', tone: 'info' },
    ],
  });
  const onCard = (traces, targetSessionId) => {
    const base =
      targetSessionId === undefined
        ? chatReducer(initialState, { type: 'SET_CURRENT_SESSION', id: 5 })
        : stateWithSessions();
    return chatReducer(base, {
      type: 'ADD_MESSAGE',
      message: callCard('call-1', traces),
      ...(targetSessionId === undefined ? {} : { targetSessionId }),
    });
  };
  const clear = (state, overrides) =>
    chatReducer(state, {
      type: 'CLEAR_SUBAGENT_CONTENT',
      toolCallId: 'call-1',
      agentId: 'research',
      dropTurn: 2,
      ...overrides,
    });

  test('the failed turn’s thinking and text go; its notice and the earlier turn stay', () => {
    expect(tracesOf(clear(onCard([twoTurns()])))[0]).toStrictEqual(afterDrop());
  });

  test('the trace is still there, and another agent’s trace is untouched (same object)', () => {
    const state = onCard([twoTurns(), twoTurns('writer')]);
    const cleared = clear(state);
    expect(tracesOf(cleared).map((t) => t.agentId)).toStrictEqual(['research', 'writer']);
    expect(tracesOf(cleared)[1]).toBe(tracesOf(state)[1]);
  });

  test('a turn with nothing to drop, or an unknown agent, changes nothing', () => {
    const before = onCard([twoTurns()]);
    expect(clear(before, { dropTurn: 7 })).toBe(before);
    expect(clear(before, { agentId: 'nobody' })).toBe(before);
  });

  test('only the card of THAT call is touched, even when another call used the same agent id', () => {
    let state = onCard([twoTurns()]);
    state = chatReducer(state, { type: 'ADD_MESSAGE', message: callCard('call-2', [twoTurns()]) });
    const cleared = clear(state);
    expect(cleared.messages[0].subagentTraces[0]).toStrictEqual(afterDrop());
    expect(cleared.messages[1]).toBe(state.messages[1]);
  });

  test('a clear for another session changes that session’s trace only', () => {
    const state = onCard([twoTurns()], 9);
    const cleared = clear(state, { targetSessionId: 9 });
    expect(cleared.sessionStates.get(9)?.messages.at(-1)?.subagentTraces).toStrictEqual([
      afterDrop(),
    ]);
    expect(cleared.messages).toBe(state.messages);
  });
});

describe('which card a trace attaches to', () => {
  const chunk = (state, overrides) =>
    chatReducer(state, chunkAction({ toolCallId: 'call-2', text: 'NEW', ...overrides }));

  test('an agent id that comes back in a later call starts a trace of its own', () => {
    // The bug this exists for: the reducer used to continue the LAST bubble of
    // the agent anywhere in the history, so a reused id ("researcher" in turn
    // 3 and again in turn 9) wrote into the old call's bubble.
    let state = stateWithTraces();
    state = chatReducer(state, { type: 'ADD_MESSAGE', message: callCard('call-2') });
    const next = chunk(state);
    expect(next.messages[0].subagentTraces[0]).toStrictEqual(trace('research', 'PARTIAL-ANSWER'));
    expect(next.messages[1].subagentTraces).toStrictEqual([trace('research', 'NEW')]);
  });

  test('a trace attaches to a saved result by its tool_call_id too', () => {
    let state = chatReducer(initialState, { type: 'SET_CURRENT_SESSION', id: 5 });
    state = chatReducer(state, {
      type: 'ADD_MESSAGE',
      message: { role: 'tool', content: 'RESULT', tool_call_id: 'call-2' },
    });
    expect(chunk(state).messages[0].subagentTraces).toStrictEqual([trace('research', 'NEW')]);
  });

  test('a chunk that lands AFTER the result card exists still goes to the live card', () => {
    // The page holds streamed text for up to 50 ms, but `tool_result` is applied
    // at once and adds a ✅ card carrying the same id as `tool_call_id`. A
    // flush that fires after that must still land on the live 🔧 card, not
    // start a stray trace on the result card.
    let state = chatReducer(initialState, { type: 'SET_CURRENT_SESSION', id: 5 });
    state = chatReducer(state, {
      type: 'ADD_MESSAGE',
      message: callCard('call-2', [trace('research', 'EARLY')]),
    });
    state = chatReducer(state, {
      type: 'ADD_MESSAGE',
      message: {
        role: 'tool',
        content: '✅ **run_subagents**',
        name: 'run_subagents',
        tool_call_id: 'call-2',
      },
    });
    const next = chunk(state, { text: '-TAIL' });
    expect(next.messages[0].subagentTraces).toStrictEqual([trace('research', 'EARLY-TAIL')]);
    expect(next.messages[1]).toBe(state.messages[1]);
  });

  test('an event for a call with no card is dropped, not attached elsewhere', () => {
    // The text is not lost: the server saves its own copy on the tool message,
    // and the end-of-turn reload brings it back.
    const before = stateWithTraces();
    expect(chunk(before, { toolCallId: 'call-unknown' })).toBe(before);
  });

  test('only the card that changed is replaced; every other message keeps its identity', () => {
    let state = stateWithTraces();
    state = chatReducer(state, { type: 'ADD_MESSAGE', message: callCard('call-2') });
    const next = chunk(state);
    expect(next.messages[0]).toBe(state.messages[0]);
    expect(next.messages[1]).not.toBe(state.messages[1]);
    // The traces array is copied, never mutated in place.
    expect(state.messages[1].subagentTraces).toBeUndefined();
  });
});

describe('SUBAGENT_CONTEXT / the context usage in a trace header', () => {
  const USAGE = { usedTokens: 1200, windowTokens: 8192, compactAtTokens: 6144 };
  const onCard = (traces) =>
    chatReducer(chatReducer(initialState, { type: 'SET_CURRENT_SESSION', id: 5 }), {
      type: 'ADD_MESSAGE',
      message: callCard('call-1', traces),
    });
  const report = (state, usage = USAGE, overrides = {}) =>
    chatReducer(state, {
      type: 'SUBAGENT_CONTEXT',
      toolCallId: 'call-1',
      agentId: 'research',
      usage,
      ...overrides,
    });

  test('creates the trace when the agent has written nothing yet', () => {
    expect(tracesOf(report(onCard()))).toStrictEqual([
      { agentId: 'research', steps: [], contextUsage: USAGE },
    ]);
  });

  test('keeps the steps, and a later report replaces the earlier one', () => {
    let state = report(onCard([trace('research', 'LOOKING')]));
    const later = { usedTokens: 6500, windowTokens: 8192, compactAtTokens: 6144 };
    state = report(state, later);
    expect(tracesOf(state)).toStrictEqual([
      { ...trace('research', 'LOOKING'), contextUsage: later },
    ]);
  });

  test('streamed text, lines and a clear keep the usage', () => {
    let state = report(onCard());
    state = chatReducer(state, chunkAction({ text: 'A', turn: 1 }));
    state = chatReducer(state, {
      type: 'SUBAGENT_OUTPUT',
      toolCallId: 'call-1',
      agentId: 'research',
      message: 'B',
      turn: 2,
    });
    state = chatReducer(state, chunkAction({ text: 'C', turn: 2 }));
    state = chatReducer(state, {
      type: 'CLEAR_SUBAGENT_CONTENT',
      toolCallId: 'call-1',
      agentId: 'research',
      dropTurn: 2,
    });
    expect(tracesOf(state)[0]).toStrictEqual({
      agentId: 'research',
      steps: [
        { kind: 'text', turn: 1, text: 'A' },
        { kind: 'notice', turn: 2, text: 'B', tone: 'info' },
      ],
      contextUsage: USAGE,
    });
  });

  test('lands in a background slot when its conversation is not on screen', () => {
    let state = stateWithSessions();
    state = chatReducer(state, {
      type: 'ADD_MESSAGE',
      message: callCard('call-1'),
      targetSessionId: 9,
    });
    const next = report(state, USAGE, { targetSessionId: 9 });
    expect(next.sessionStates.get(9)?.messages.at(-1)?.subagentTraces).toStrictEqual([
      { agentId: 'research', steps: [], contextUsage: USAGE },
    ]);
    expect(next.messages).toBe(state.messages);
  });
});

describe('tool cards in the store (Phase 2)', () => {
  const onCard = () =>
    chatReducer(chatReducer(initialState, { type: 'SET_CURRENT_SESSION', id: 5 }), {
      type: 'ADD_MESSAGE',
      message: callCard('call-1'),
    });
  const toolCall = (state, nestedCallId, extra = {}) =>
    chatReducer(state, {
      type: 'SUBAGENT_TOOL_CALL',
      toolCallId: 'call-1',
      agentId: 'research',
      nestedCallId,
      name: 'fetch_url',
      arguments: '{}',
      turn: 1,
      ...extra,
    });
  const toolResult = (state, nestedCallId, text, extra = {}) =>
    chatReducer(state, {
      type: 'SUBAGENT_TOOL_RESULT',
      toolCallId: 'call-1',
      agentId: 'research',
      nestedCallId,
      result: { text, isError: false },
      ...extra,
    });
  const steps = (state) => tracesOf(state)[0].steps;

  test('a call, its progress and its result build one card', () => {
    let state = toolCall(onCard(), '1.0');
    state = chatReducer(state, {
      type: 'SUBAGENT_OUTPUT',
      toolCallId: 'call-1',
      agentId: 'research',
      message: 'fetching',
      turn: 1,
      nestedCallId: '1.0',
    });
    state = toolResult(state, '1.0', 'page text');
    expect(steps(state)).toStrictEqual([
      {
        kind: 'tool',
        turn: 1,
        callId: '1.0',
        name: 'fetch_url',
        arguments: '{}',
        progress: 'fetching',
        result: { text: 'page text', isError: false },
      },
    ]);
  });

  test('a line with a tone is a notice in that tone', () => {
    const state = chatReducer(onCard(), {
      type: 'SUBAGENT_OUTPUT',
      toolCallId: 'call-1',
      agentId: 'research',
      message: '⚠ stopped',
      turn: 1,
      tone: 'error',
    });
    expect(steps(state)).toStrictEqual([
      { kind: 'notice', turn: 1, text: '⚠ stopped', tone: 'error' },
    ]);
  });

  test('the final mark sets the trace’s finalTurn; a repeat or a stranger changes nothing (Phase 3)', () => {
    const mark = (state, agentId, turn) =>
      chatReducer(state, { type: 'SUBAGENT_FINAL', toolCallId: 'call-1', agentId, turn });
    const before = toolCall(onCard(), '1.0');
    const marked = mark(before, 'research', 2);
    expect(tracesOf(marked)[0].finalTurn).toBe(2);
    expect(steps(marked)).toBe(steps(before));
    expect(mark(marked, 'research', 2).messages).toBe(marked.messages);
    expect(mark(before, 'nobody', 2).messages).toBe(before.messages);
  });

  test('a result for a card that does not exist leaves the messages untouched', () => {
    const state = toolCall(onCard(), '1.0');
    expect(toolResult(state, '9.9', 'x').messages).toBe(state.messages);
  });

  test('a result for an agent with no trace creates nothing', () => {
    const state = onCard();
    expect(toolResult(state, '1.0', 'x').messages).toBe(state.messages);
  });

  test('a nested key equal to the parent call id touches only the agent’s card', () => {
    let state = toolCall(onCard(), 'call-1');
    state = toolResult(state, 'call-1', 'mine');
    const card = state.messages.at(-1);
    expect(card.content).toBe(callCard('call-1').content);
    expect(card.subagentTraces[0].steps[0].result.text).toBe('mine');
  });

  test('a finished card keeps the agent’s earlier steps’ identity', () => {
    let state = chatReducer(onCard(), chunkAction({ text: 'before', turn: 1 }));
    state = toolCall(state, '1.0');
    const next = toolResult(state, '1.0', 'r');
    expect(steps(next)[0]).toBe(steps(state)[0]);
  });

  test('lands in a background slot when its conversation is not on screen', () => {
    let state = stateWithSessions();
    state = chatReducer(state, {
      type: 'ADD_MESSAGE',
      message: callCard('call-1'),
      targetSessionId: 9,
    });
    const next = toolCall(state, '1.0', { targetSessionId: 9 });
    expect(next.sessionStates.get(9)?.messages.at(-1)?.subagentTraces[0].steps).toHaveLength(1);
    expect(next.messages).toBe(state.messages);
  });
});

describe('SUBAGENT_OUTPUT and SUBAGENT_CHUNK build steps', () => {
  const onCard = () =>
    chatReducer(chatReducer(initialState, { type: 'SET_CURRENT_SESSION', id: 5 }), {
      type: 'ADD_MESSAGE',
      message: callCard('call-1'),
    });
  const output = (state, message, turn = 1) =>
    chatReducer(state, {
      type: 'SUBAGENT_OUTPUT',
      toolCallId: 'call-1',
      agentId: 'research',
      message,
      turn,
    });
  const steps = (state) => tracesOf(state)[0].steps;

  test('consecutive lines of one turn are one notice, joined by a newline', () => {
    expect(steps(output(output(onCard(), 'FIRST-LINE'), 'SECOND-LINE'))).toStrictEqual([
      { kind: 'notice', turn: 1, text: 'FIRST-LINE\nSECOND-LINE', tone: 'info' },
    ]);
  });

  test('reasoning and reply text of one turn are separate steps', () => {
    let state = onCard();
    state = chatReducer(state, chunkAction({ chunkType: 'thinking', text: 'Let me ' }));
    state = chatReducer(state, chunkAction({ chunkType: 'thinking', text: 'think.' }));
    state = chatReducer(state, chunkAction({ text: 'Answer.' }));
    expect(steps(state)).toStrictEqual([
      { kind: 'thinking', turn: 1, text: 'Let me think.' },
      { kind: 'text', turn: 1, text: 'Answer.' },
    ]);
  });

  test('a chunk extends only the last step: the earlier steps keep their identity', () => {
    let state = chatReducer(onCard(), chunkAction({ chunkType: 'thinking', text: 'a' }));
    state = chatReducer(state, chunkAction({ text: 'b' }));
    const next = chatReducer(state, chunkAction({ text: 'c' }));
    expect(steps(next)[0]).toBe(steps(state)[0]);
    expect(steps(next)[1]).toStrictEqual({ kind: 'text', turn: 1, text: 'bc' });
  });
});

/** A turn with every kind of content a switch could disturb. */
const TURN = [
  ['status', { phase: 'responding', tokensUsed: 1200, tokenLimit: 32768 }],
  ['thinking', { content: 'Need to read it.' }],
  ['chunk', { content: 'Let me look. ' }],
  ['tool_call', { name: 'run_command', arguments: { command: 'ls' } }],
  ['approval_request', { requestId: 'req-1', toolName: 'run_command', args: { command: 'ls' } }],
  ['tool_result', { name: 'run_command', result: 'a.txt', duration: 4, toolCallId: 'c1' }],
  ['chunk', { content: 'First try' }],
  ['clear_assistant', {}],
  ['chunk', { content: 'Found a.txt.' }],
  ['tool_call', { name: 'run_subagents', arguments: { agents: [] }, toolCallId: 'sub-1' }],
  [
    'subagent_context',
    {
      toolCallId: 'sub-1',
      agentId: 'researcher',
      usedTokens: 900,
      windowTokens: 8192,
      compactAtTokens: 6144,
    },
  ],
  ['subagent_output', { toolCallId: 'sub-1', agentId: 'researcher', message: 'starting', turn: 1 }],
  [
    'subagent_chunk',
    { toolCallId: 'sub-1', agentId: 'researcher', type: 'thinking', text: 'hmm', turn: 1 },
  ],
  ['subagent_chunk', { toolCallId: 'sub-1', agentId: 'researcher', text: 'half', turn: 1 }],
  ['clear_subagent', { toolCallId: 'sub-1', agentId: 'researcher', dropTurn: 1 }],
  ['subagent_chunk', { toolCallId: 'sub-1', agentId: 'researcher', text: 'redone', turn: 2 }],
  [
    'subagent_tool_call',
    {
      toolCallId: 'sub-1',
      agentId: 'researcher',
      turn: 2,
      nestedCallId: '2.0',
      name: 'web_search',
      arguments: '{"queries":["x"]}',
    },
  ],
  [
    'subagent_output',
    {
      toolCallId: 'sub-1',
      agentId: 'researcher',
      message: 'searching',
      turn: 2,
      nestedCallId: '2.0',
    },
  ],
  [
    'subagent_tool_result',
    {
      toolCallId: 'sub-1',
      agentId: 'researcher',
      nestedCallId: '2.0',
      result: { text: 'three results', isError: false },
    },
  ],
  [
    'subagent_output',
    { toolCallId: 'sub-1', agentId: 'researcher', message: '⚠ slow', turn: 2, tone: 'warning' },
  ],
  ['subagent_final', { toolCallId: 'sub-1', agentId: 'researcher', turn: 2 }],
  // The result is applied at once, but streamed text is held for a moment: a
  // chunk that arrives AFTER the result card exists must still reach the live card.
  ['tool_result', { name: 'run_subagents', result: 'done', duration: 9, toolCallId: 'sub-1' }],
  ['subagent_chunk', { toolCallId: 'sub-1', agentId: 'researcher', text: ' (late tail)', turn: 2 }],
  ['compact_progress', { message: 'Compacting conversation...' }],
  ['error', { message: 'provider fell over' }],
];

/** The parts of a session the user sees. Message ids are random, so dropped. */
function visible(state) {
  return {
    messages: state.messages.map(({ id: _id, ...rest }) => rest),
    error: state.error,
    tokenStats: state.tokenStats,
    compactingPhases: state.compactingPhases,
    activeSubagentId: state.activeSubagentId,
    pendingCommand: state.pendingCommand,
    pendingApprovalId: state.pendingApprovalId,
  };
}

describe('switching conversations while a turn streams', () => {
  // The client used to hold a background session's events in a buffer and
  // replay it on top of a fresh database copy when the user came back. The
  // database already had part of what the buffer held, so text was doubled;
  // what streamed in during the reload was lost; errors were never replayed;
  // and the tool call still running was invisible. Now every event is applied
  // to its own session as it arrives — these checks pin that a conversation
  // the user leaves and comes back to ends up EXACTLY as if they never left.

  /** Apply one SSE frame the way the chat-stream hook does, owned by `owner`. */
  function applyFrame(state, event, data, owner) {
    const outcome = routeSseEvent(event, data, {
      targetSessionId: owner,
      approvalOwner: owner,
      compactOwner: owner,
      doneOwner: owner,
      subagentOwner: owner,
    });
    let next = state;
    for (const action of outcome.actions) next = chatReducer(next, action);
    if (outcome.subagentChunk) {
      // The hook coalesces these for 50 ms; the store action is the same.
      next = chatReducer(next, chunkFromOutcome(outcome.subagentChunk, owner));
    }
    return next;
  }

  /** Session 7 on screen with a user prompt, its turn streaming. */
  function startTurnIn7() {
    let state = chatReducer(initialState, { type: 'SET_CURRENT_SESSION', id: 7 });
    state = chatReducer(state, { type: 'START_STREAMING', sessionId: 7 });
    return chatReducer(state, {
      type: 'ADD_MESSAGE',
      message: { role: 'user', content: 'what is here?' },
      targetSessionId: 7,
    });
  }

  for (let leaveAt = 0; leaveAt <= TURN.length; leaveAt += 1) {
    test(`leaving after frame ${leaveAt} and coming back shows the same conversation`, () => {
      let stayed = startTurnIn7();
      for (const [event, data] of TURN) stayed = applyFrame(stayed, event, data, 7);

      let left = startTurnIn7();
      TURN.forEach(([event, data], index) => {
        if (index === leaveAt) left = chatReducer(left, { type: 'SET_CURRENT_SESSION', id: 9 });
        left = applyFrame(left, event, data, 7);
      });
      if (leaveAt === TURN.length) left = chatReducer(left, { type: 'SET_CURRENT_SESSION', id: 9 });
      left = chatReducer(left, { type: 'SET_CURRENT_SESSION', id: 7 });

      expect(visible(left)).toStrictEqual(visible(stayed));
    });
  }

  test('a background turn never touches the conversation on screen', () => {
    let state = startTurnIn7();
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 9 });
    state = chatReducer(state, {
      type: 'ADD_MESSAGE',
      message: { role: 'user', content: 'nine' },
      targetSessionId: 9,
    });
    const before = visible(state);
    for (const [event, data] of TURN) state = applyFrame(state, event, data, 7);
    expect(visible(state)).toStrictEqual(before);
  });

  test('a background error waits in its own conversation', () => {
    let state = startTurnIn7();
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 9 });
    state = applyFrame(state, 'error', { message: 'provider fell over' }, 7);
    expect(state.error).toBeNull();
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 7 });
    expect(state.error).toBe('provider fell over');
  });

  test('a background approval does not pop up over another conversation', () => {
    let state = startTurnIn7();
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 9 });
    state = applyFrame(
      state,
      'approval_request',
      { requestId: 'req-1', toolName: 'run_command', args: { command: 'rm x' } },
      7
    );
    expect(state.showApproval).toBe(false);
    expect(state.pendingApprovalId).toBeNull();
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 7 });
    expect(state.showApproval).toBe(true);
    expect(state.pendingApprovalId).toBe('req-1');
  });

  test('a session with no approval never shows the new-chat mirror’s approval', () => {
    let state = chatReducer(initialState, { type: 'START_STREAMING', sessionId: -1 });
    state = chatReducer(state, {
      type: 'SHOW_APPROVAL',
      command: { name: 'run_command', args: { command: 'ls' } },
      requestId: 'new-chat-req',
      targetSessionId: -1,
    });
    expect(state.showApproval).toBe(true);
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 9 });
    expect(state.showApproval).toBe(false);
    expect(state.pendingApprovalId).toBeNull();
  });

  test('one conversation’s running sub-agent is not another’s steer target', () => {
    let state = startTurnIn7();
    state = applyFrame(state, 'subagent_output', { agentId: 'researcher', message: 'go' }, 7);
    expect(state.activeSubagentId).toBe('researcher');
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 9 });
    expect(state.activeSubagentId).toBeNull();
    state = applyFrame(state, 'subagent_chunk', { agentId: 'writer', text: 'x' }, 7);
    expect(state.activeSubagentId).toBeNull();
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 7 });
    expect(state.activeSubagentId).toBe('writer');
  });

  test('a turn ending clears only its own session’s sub-agent', () => {
    let state = startTurnIn7();
    state = chatReducer(state, { type: 'START_STREAMING', sessionId: 9 });
    state = applyFrame(state, 'subagent_output', { agentId: 'seven', message: 'go' }, 7);
    state = applyFrame(state, 'subagent_output', { agentId: 'nine', message: 'go' }, 9);
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 9 });
    expect(state.activeSubagentId).toBe('seven');
    state = chatReducer(state, { type: 'START_STREAMING', sessionId: 9 });
    state = applyFrame(state, 'subagent_output', { agentId: 'nine', message: 'go' }, 9);
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 7 });
    expect(state.activeSubagentId).toBeNull();
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 9 });
    expect(state.activeSubagentId).toBe('nine');
  });

  test('a new chat’s early frames are on screen while the new-chat view is', () => {
    let state = chatReducer(initialState, { type: 'START_STREAMING', sessionId: -1 });
    state = applyFrame(state, 'error', { message: 'no such model' }, -1);
    state = applyFrame(state, 'chunk', { content: 'hi' }, -1);
    expect(state.error).toBe('no such model');
    expect(state.messages.at(-1).content).toBe('hi');
    expect(state.newSessionState.messages).toHaveLength(0);
  });

  test('a new chat left before it was saved keeps its transcript once it is', () => {
    let state = chatReducer(initialState, { type: 'START_STREAMING', sessionId: -1 });
    state = chatReducer(state, {
      type: 'ADD_MESSAGE',
      message: { role: 'user', content: 'opening prompt' },
      targetSessionId: -1,
    });
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 9 });
    state = applyFrame(state, 'chunk', { content: 'early ' }, -1);
    state = chatReducer(state, { type: 'RENAME_STREAMING', fromSessionId: -1, toSessionId: 12 });
    state = applyFrame(state, 'chunk', { content: 'reply' }, 12);
    expect(state.newSessionState.messages).toHaveLength(0);
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 12 });
    expect(state.messages.map((m) => m.content)).toStrictEqual(['opening prompt', 'early reply']);
  });

  test('the new chat on screen keeps its transcript when the server saves it', () => {
    let state = chatReducer(initialState, { type: 'START_STREAMING', sessionId: -1 });
    state = chatReducer(state, {
      type: 'ADD_MESSAGE',
      message: { role: 'user', content: 'opening prompt' },
      targetSessionId: -1,
    });
    state = chatReducer(state, { type: 'RENAME_STREAMING', fromSessionId: -1, toSessionId: 12 });
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 12, adoptNewChat: true });
    expect(state.messages.map((m) => m.content)).toStrictEqual(['opening prompt']);
  });

  test('opening another session from the new-chat view does not take the new chat with it', () => {
    let state = chatReducer(initialState, { type: 'START_STREAMING', sessionId: -1 });
    state = chatReducer(state, {
      type: 'ADD_MESSAGE',
      message: { role: 'user', content: 'opening prompt' },
      targetSessionId: -1,
    });
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 9 });
    expect(state.messages).toStrictEqual([]);
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: null });
    expect(state.messages.map((m) => m.content)).toStrictEqual(['opening prompt']);
  });

  test('a streaming session the client tracks has a live transcript', () => {
    let state = startTurnIn7();
    expect(hasLiveTranscript(state, 7)).toBe(true);
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 9 });
    expect(hasLiveTranscript(state, 7)).toBe(true);
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 7 });
    expect(hasLiveTranscript(state, 7)).toBe(false);
    expect(hasLiveTranscript(state, 9)).toBe(false);
  });
});

// They used to be single app-wide fields. One conversation's pending steer
// locked every other conversation's steer box; an unacknowledged steer was
// put back in whichever composer mounted next (so it could land in a
// different conversation); and a steer the server had already saved itself
// (it does, when the turn ends before a tool step could pick it up) was put
// back as well, so sending it again duplicated it. All three are per
// conversation now, and the end of a turn compares the saved history before
// restoring anything.

const STEER_TEXT = 'make every fact shorter';

const steerDraft = (id, text = STEER_TEXT, copiesAtSend = 0) => ({
  id,
  text,
  target: 'main',
  copiesAtSend,
});

describe('steering drafts, restore text and the model-switch flag', () => {
  const userMessage = (content) => ({ role: 'user', content });

  /** Sessions 5 (on screen) and 9 both streaming. */
  function twoStreaming() {
    let state = chatReducer(initialState, { type: 'SET_CURRENT_SESSION', id: 5 });
    state = chatReducer(state, { type: 'START_STREAMING', sessionId: 5 });
    return chatReducer(state, { type: 'START_STREAMING', sessionId: 9 });
  }

  test('a steering draft belongs to the session it was sent for', () => {
    let state = twoStreaming();
    state = chatReducer(state, { type: 'ADD_STEER_DRAFT', sessionId: 9, draft: steerDraft('d1') });
    expect(state.steerDrafts.has(9)).toBe(true);
    expect(state.steerDrafts.has(5)).toBe(false);
  });

  test('releasing a draft that does not exist changes nothing', () => {
    const state = twoStreaming();
    expect(chatReducer(state, { type: 'RELEASE_STEER_DRAFT', sessionId: 5, id: 'd5' })).toBe(state);
  });

  test('several steers can be pending at once and are released one by one', () => {
    let state = twoStreaming();
    state = chatReducer(state, {
      type: 'ADD_STEER_DRAFT',
      sessionId: 5,
      draft: steerDraft('a', 'one'),
    });
    state = chatReducer(state, {
      type: 'ADD_STEER_DRAFT',
      sessionId: 5,
      draft: steerDraft('b', 'two'),
    });
    expect(state.steerDrafts.get(5)?.map((d) => d.id)).toEqual(['a', 'b']);
    state = chatReducer(state, { type: 'RELEASE_STEER_DRAFT', sessionId: 5, id: 'a' });
    expect(state.steerDrafts.get(5)?.map((d) => d.id)).toEqual(['b']);
    state = chatReducer(state, { type: 'RELEASE_STEER_DRAFT', sessionId: 5, id: 'b' });
    expect(state.steerDrafts.has(5)).toBe(false);
  });

  test('at the end of a turn, unsaved steers are put back together and saved ones are not', () => {
    let state = twoStreaming();
    state = chatReducer(state, {
      type: 'ADD_STEER_DRAFT',
      sessionId: 5,
      draft: steerDraft('a', 'one'),
    });
    state = chatReducer(state, {
      type: 'ADD_STEER_DRAFT',
      sessionId: 5,
      draft: steerDraft('b', 'two'),
    });
    state = chatReducer(state, {
      type: 'ADD_STEER_DRAFT',
      sessionId: 5,
      draft: steerDraft('c', 'one'),
    });
    // The server saved one copy of 'one' (the oldest) and nothing else.
    state = chatReducer(state, { type: 'ADD_MESSAGE', message: userMessage('one') });
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 5 });
    expect(state.steerRestoreTexts.get(5)).toBe('two\none');
  });

  test('a turn ending settles only ITS session’s draft', () => {
    let state = twoStreaming();
    state = chatReducer(state, { type: 'ADD_STEER_DRAFT', sessionId: 5, draft: steerDraft('d5') });
    state = chatReducer(state, {
      type: 'ADD_STEER_DRAFT',
      sessionId: 9,
      draft: steerDraft('d9', 'other'),
    });
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 5 });
    expect(state.steerDrafts.has(5)).toBe(false);
    expect(state.steerDrafts.get(9)?.[0]?.id).toBe('d9');
    expect(state.steerRestoreTexts.has(9)).toBe(false);
  });

  test('an unacknowledged steer that is not in the history is put back, for its own session', () => {
    let state = twoStreaming();
    state = chatReducer(state, { type: 'ADD_MESSAGE', message: userMessage('hello') });
    state = chatReducer(state, { type: 'ADD_STEER_DRAFT', sessionId: 5, draft: steerDraft('d5') });
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 5 });
    expect(state.steerRestoreTexts.get(5)).toBe(STEER_TEXT);
    expect(state.steerRestoreTexts.has(9)).toBe(false);
  });

  test('a steer the server already saved is NOT put back (conversation on screen)', () => {
    let state = twoStreaming();
    state = chatReducer(state, { type: 'ADD_STEER_DRAFT', sessionId: 5, draft: steerDraft('d5') });
    // The turn's end reloads the transcript from the database before STOP: the
    // server saved the steer as a user message.
    state = chatReducer(state, { type: 'ADD_MESSAGE', message: userMessage(STEER_TEXT) });
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 5 });
    expect(state.steerDrafts.has(5)).toBe(false);
    expect(state.steerRestoreTexts.has(5)).toBe(false);
  });

  test('a steer the server already saved is NOT put back (conversation in the background)', () => {
    let state = twoStreaming();
    state = chatReducer(state, { type: 'ADD_STEER_DRAFT', sessionId: 9, draft: steerDraft('d9') });
    state = chatReducer(state, {
      type: 'ADD_MESSAGE',
      message: userMessage(STEER_TEXT),
      targetSessionId: 9,
    });
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 9 });
    expect(state.steerRestoreTexts.has(9)).toBe(false);
    expect(state.steerRestoreTexts.has(5)).toBe(false);
  });

  test('an identical EARLIER message does not count as the saved steer', () => {
    let state = twoStreaming();
    // The transcript already held one copy when the steer was sent.
    state = chatReducer(state, { type: 'ADD_MESSAGE', message: userMessage(STEER_TEXT) });
    state = chatReducer(state, {
      type: 'ADD_STEER_DRAFT',
      sessionId: 5,
      draft: steerDraft('d5', STEER_TEXT, 1),
    });
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 5 });
    expect(state.steerRestoreTexts.get(5)).toBe(STEER_TEXT);
  });

  test('one MORE copy than before the steer counts as the saved steer', () => {
    let state = twoStreaming();
    state = chatReducer(state, { type: 'ADD_MESSAGE', message: userMessage(STEER_TEXT) });
    state = chatReducer(state, {
      type: 'ADD_STEER_DRAFT',
      sessionId: 5,
      draft: steerDraft('d5', STEER_TEXT, 1),
    });
    state = chatReducer(state, { type: 'ADD_MESSAGE', message: userMessage(STEER_TEXT) });
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 5 });
    expect(state.steerRestoreTexts.has(5)).toBe(false);
  });

  test('an acknowledged draft has nothing left to settle', () => {
    let state = twoStreaming();
    state = chatReducer(state, { type: 'ADD_STEER_DRAFT', sessionId: 5, draft: steerDraft('d5') });
    state = chatReducer(state, { type: 'RELEASE_STEER_DRAFT', sessionId: 5, id: 'd5' });
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 5 });
    expect(state.steerRestoreTexts.has(5)).toBe(false);
  });

  test('restored text stays with its conversation when the user switches', () => {
    let state = twoStreaming();
    state = chatReducer(state, { type: 'ADD_STEER_DRAFT', sessionId: 5, draft: steerDraft('d5') });
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 9 });
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 5 });
    // The user is looking at 9; the text belongs to 5 and is filed under 5.
    expect(state.steerRestoreTexts.get(5)).toBe(STEER_TEXT);
    expect(state.steerRestoreTexts.has(9)).toBe(false);
    state = chatReducer(state, { type: 'CLEAR_STEER_RESTORE', sessionId: 9 });
    expect(state.steerRestoreTexts.get(5)).toBe(STEER_TEXT);
    state = chatReducer(state, { type: 'CLEAR_STEER_RESTORE', sessionId: 5 });
    expect(state.steerRestoreTexts.has(5)).toBe(false);
  });

  test('a pending model switch belongs to its session', () => {
    let state = twoStreaming();
    state = chatReducer(state, { type: 'SET_MODEL_SWITCH_PENDING', sessionId: 9, pending: true });
    expect(state.modelSwitchPendingSessions.has(9)).toBe(true);
    expect(state.modelSwitchPendingSessions.has(5)).toBe(false);
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 5 });
    expect(state.modelSwitchPendingSessions.has(9)).toBe(true);
    state = chatReducer(state, { type: 'STOP_STREAMING', sessionId: 9 });
    expect(state.modelSwitchPendingSessions.has(9)).toBe(false);
  });

  test('a pending model switch is released by the confirmation for its session', () => {
    let state = twoStreaming();
    state = chatReducer(state, { type: 'SET_MODEL_SWITCH_PENDING', sessionId: 5, pending: true });
    state = chatReducer(state, { type: 'SET_MODEL_SWITCH_PENDING', sessionId: 9, pending: true });
    state = chatReducer(state, { type: 'SET_MODEL_SWITCH_PENDING', sessionId: 9, pending: false });
    expect([...state.modelSwitchPendingSessions]).toStrictEqual([5]);
  });

  test('SET_SESSION_SELECTION leaves the global compaction provider alone when the defaults do not state it (BUG 9)', () => {
    // `defaults.compactionProviderId` is typed as always present, so a caller
    // that omits it compiles; the reducer used to write `undefined` over a
    // pin that was set.
    const selection = {
      model: 'm',
      providerId: 'p',
      compaction: { kind: 'inherit-default' },
      reasoningEffort: null,
      compactionReasoningEffort: null,
    };
    const defaultsWithout = {
      model: 'm',
      providerId: 'p',
      compactionModel: 'beam',
      reasoningEffort: 'off',
      compactionReasoningEffort: 'off',
    };
    let state = chatReducer(initialState, {
      type: 'SET_DEFAULT_SELECTION',
      model: 'm',
      providerId: 'p',
      compactionModel: 'beam',
      compactionProviderId: 'ollama-cloud',
    });
    expect(state.defaultCompactionProviderId).toBe('ollama-cloud');
    state = chatReducer(state, {
      type: 'SET_SESSION_SELECTION',
      selection,
      defaults: defaultsWithout,
    });
    expect(state.defaultCompactionProviderId).toBe('ollama-cloud');
    // a stated value is applied, and `null` still means "clear it"
    state = chatReducer(state, {
      type: 'SET_SESSION_SELECTION',
      selection,
      defaults: { ...defaultsWithout, compactionProviderId: 'other' },
    });
    expect(state.defaultCompactionProviderId).toBe('other');
    state = chatReducer(state, {
      type: 'SET_SESSION_SELECTION',
      selection,
      defaults: { ...defaultsWithout, compactionProviderId: null },
    });
    expect(state.defaultCompactionProviderId).toBeNull();
  });

  test('discarding a session drops its steer and switch state', () => {
    let state = twoStreaming();
    state = chatReducer(state, { type: 'ADD_STEER_DRAFT', sessionId: 9, draft: steerDraft('d9') });
    state = chatReducer(state, { type: 'SET_MODEL_SWITCH_PENDING', sessionId: 9, pending: true });
    state = chatReducer(state, { type: 'DISCARD_SESSION', sessionId: 9 });
    expect(state.steerDrafts.has(9)).toBe(false);
    expect(state.modelSwitchPendingSessions.has(9)).toBe(false);
  });
});

describe('the wiring the components must keep', () => {
  // The components cannot run without React, so the source is read.
  const readSource = (path) =>
    fs.readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const steerInputSource = readSource('../src/components/SteerInput/SteerInput.tsx');
  const chatInputSource = readSource('../src/components/ChatInput/ChatInput.tsx');
  const statusBarSource = readSource('../src/components/StatusBar/StatusBar.tsx');

  test('the steer box files its draft under the session it sent to, not the one on screen later', () => {
    expect(steerInputSource).toContain('sessionId: streamingSessionId');
    expect(steerInputSource).toContain('copiesAtSend');
    expect(steerInputSource).toContain("type: 'ADD_STEER_DRAFT'");
  });

  test('the composer only takes the restore text of the conversation it shows', () => {
    expect(chatInputSource).toContain('state.steerRestoreTexts.get(state.currentSessionId)');
    expect(chatInputSource).toContain(
      "type: 'CLEAR_STEER_RESTORE', sessionId: state.currentSessionId"
    );
  });

  test('the status bar shows the pending switch of the conversation on screen only', () => {
    expect(statusBarSource).toContain('modelSwitchPendingSessions.has(currentSessionId)');
  });
});

describe('background updates go through the batched dispatcher', () => {
  // The updates of a conversation that is not on screen are queued and applied
  // together once per interval; every ordinary dispatch applies the queue first.
  // These checks replay the SAME ordered actions two ways — one by one straight
  // into the reducer, and through the dispatcher with the stream hook's rule
  // (queue when the owner is not on screen, dispatch otherwise) — and require
  // the same final state. Batching may change WHEN an update is applied, never
  // the order, and a reload from the database must never be followed by older
  // queued text.

  const BATCH_INTERVAL = 1000;

  /**
   * Replay a script of steps. A step is `{ frame: [event, data, owner] }` (routed
   * like the stream hook routes it), `{ action }` (a plain dispatch) or
   * `{ tick: ms }` (time passes). With `batched` false every action is applied
   * straight away.
   */
  function play(script, { batched }) {
    let state = initialState;
    const clock = createFakeClock();
    const dispatcher = createBatchedDispatcher(
      (action) => {
        state = chatReducer(state, action);
      },
      { intervalMs: BATCH_INTERVAL, schedule: clock.schedule, cancel: clock.cancel }
    );
    const onScreen = () => state.currentSessionId ?? -1;
    const send = (action, owner) => {
      if (!batched) {
        state = chatReducer(state, action);
      } else if (owner !== undefined && owner !== onScreen()) {
        dispatcher.dispatchBackground(action);
      } else {
        dispatcher.dispatch(action);
      }
    };
    for (const step of script) {
      if (step.tick !== undefined) {
        clock.advance(step.tick);
      } else if (step.frame) {
        const [event, data, owner] = step.frame;
        const outcome = routeSseEvent(event, data, {
          targetSessionId: owner,
          approvalOwner: owner,
          compactOwner: owner,
          doneOwner: owner,
          subagentOwner: owner,
        });
        for (const action of outcome.actions) send(action, owner);
        if (outcome.subagentChunk) {
          send(chunkFromOutcome(outcome.subagentChunk, owner), owner);
        }
      } else {
        send(step.action, step.owner);
      }
    }
    dispatcher.flush();
    return state;
  }

  /** Every session's transcript, ids dropped (they are random). */
  function transcripts(state) {
    const strip = (messages) => messages.map(({ id: _id, ...rest }) => rest);
    const out = { onScreen: strip(state.messages) };
    for (const [id, slot] of state.sessionStates) out[id] = strip(slot.messages);
    return out;
  }

  const turnScript = (leaveAt, { ticks }) => {
    const steps = [
      { action: { type: 'SET_CURRENT_SESSION', id: 7 } },
      { action: { type: 'START_STREAMING', sessionId: 7 } },
      {
        action: {
          type: 'ADD_MESSAGE',
          message: { role: 'user', content: 'what is here?' },
          targetSessionId: 7,
        },
        owner: 7,
      },
    ];
    TURN.forEach(([event, data], index) => {
      if (index === leaveAt) steps.push({ action: { type: 'SET_CURRENT_SESSION', id: 9 } });
      steps.push({ frame: [event, data, 7] });
      if (ticks && index % 4 === 3) steps.push({ tick: BATCH_INTERVAL });
    });
    if (leaveAt === TURN.length) steps.push({ action: { type: 'SET_CURRENT_SESSION', id: 9 } });
    steps.push({ action: { type: 'SET_CURRENT_SESSION', id: 7 } });
    return steps;
  };

  for (const ticks of [false, true]) {
    for (let leaveAt = 0; leaveAt <= TURN.length; leaveAt += 1) {
      test(`leaving after frame ${leaveAt} and coming back ends the same batched or not${ticks ? ' (with the timer firing along the way)' : ''}`, () => {
        const script = turnScript(leaveAt, { ticks });
        const batched = play(script, { batched: true });
        const direct = play(script, { batched: false });
        expect(visible(batched)).toStrictEqual(visible(direct));
        expect(transcripts(batched)).toStrictEqual(transcripts(direct));
      });
    }
  }

  test('background updates are held back until the interval, then arrive together', () => {
    let state = chatReducer(initialState, { type: 'SET_CURRENT_SESSION', id: 5 });
    state = chatReducer(state, { type: 'START_STREAMING', sessionId: 7 });
    const clock = createFakeClock();
    const dispatcher = createBatchedDispatcher(
      (action) => {
        state = chatReducer(state, action);
      },
      { intervalMs: BATCH_INTERVAL, schedule: clock.schedule, cancel: clock.cancel }
    );
    const slotText = () => state.sessionStates.get(7)?.messages.at(-1)?.content ?? '';
    for (const piece of ['one ', 'two ', 'three']) {
      dispatcher.dispatchBackground({
        type: 'APPLY_ASSISTANT_DELTA',
        content: piece,
        targetSessionId: 7,
      });
    }
    expect(slotText()).toBe('');
    clock.advance(BATCH_INTERVAL);
    expect(slotText()).toBe('one two three');
  });

  test('a reload from the database is never followed by older queued text', () => {
    const dbMessages = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'the final reply' },
      { role: 'user', content: STEER_TEXT },
    ];
    const script = [
      { action: { type: 'SET_CURRENT_SESSION', id: 5 } },
      { action: { type: 'START_STREAMING', sessionId: 5 } },
      { action: { type: 'START_STREAMING', sessionId: 7 } },
      { action: { type: 'ADD_STEER_DRAFT', sessionId: 7, draft: steerDraft('d7') } },
      { frame: ['chunk', { content: 'the final ' }, 7] },
      { frame: ['chunk', { content: 'reply' }, 7] },
      // The turn ends: the transcript is reloaded from the database, then settled.
      {
        action: {
          type: 'SET_MESSAGES',
          messages: dbMessages,
          targetSessionId: 7,
          allowEmptyWhileStreaming: true,
        },
      },
      { action: { type: 'STOP_STREAMING', sessionId: 7 } },
    ];
    // Compared before the turn is stopped, which releases the transcript.
    const beforeStop = script.slice(0, -1);
    const batched = play(beforeStop, { batched: true });
    const direct = play(beforeStop, { batched: false });
    expect(transcripts(batched)).toStrictEqual(transcripts(direct));
    expect(transcripts(batched)[7].map((m) => m.content)).toStrictEqual([
      'go',
      'the final reply',
      STEER_TEXT,
    ]);
    expect(play(script, { batched: true }).steerRestoreTexts.has(7)).toBe(false);
  });

  test('a new chat left before it was saved ends the same batched or not', () => {
    const script = [
      { action: { type: 'START_STREAMING', sessionId: -1 } },
      {
        action: {
          type: 'ADD_MESSAGE',
          message: { role: 'user', content: 'opening prompt' },
          targetSessionId: -1,
        },
        owner: -1,
      },
      { action: { type: 'SET_CURRENT_SESSION', id: 9 } },
      { frame: ['chunk', { content: 'early ' }, -1] },
      { frame: ['chunk', { content: 'text ' }, -1] },
      { action: { type: 'RENAME_STREAMING', fromSessionId: -1, toSessionId: 12 } },
      { frame: ['chunk', { content: 'reply' }, 12] },
      { action: { type: 'SET_CURRENT_SESSION', id: 12 } },
    ];
    const batched = play(script, { batched: true });
    const direct = play(script, { batched: false });
    expect(transcripts(batched)).toStrictEqual(transcripts(direct));
    expect(batched.messages.map((m) => m.content)).toStrictEqual([
      'opening prompt',
      'early text reply',
    ]);
    expect(batched.newSessionState.messages).toHaveLength(0);
  });

  test('a conversation that comes on screen while its update is queued still lands in the right place', () => {
    const script = [
      { action: { type: 'SET_CURRENT_SESSION', id: 5 } },
      { action: { type: 'START_STREAMING', sessionId: 7 } },
      { frame: ['chunk', { content: 'queued while 7 was in the background' }, 7] },
      { action: { type: 'SET_CURRENT_SESSION', id: 7 } },
      { frame: ['chunk', { content: ' and dispatched while on screen' }, 7] },
    ];
    const batched = play(script, { batched: true });
    expect(batched.messages.at(-1).content).toBe(
      'queued while 7 was in the background and dispatched while on screen'
    );
    expect(transcripts(batched)).toStrictEqual(transcripts(play(script, { batched: false })));
  });
});

describe('the server’s book of traces writes what the client’s reducer writes', () => {
  // The chat route files every write in a `SubagentTraceBook`, and the end-of-
  // turn reload replaces the live trace with what the book saved. Both apply
  // the same step rule, so the same writes in the same order must give the
  // same steps.
  test('lines and chunks over two turns, then a clear, leave identical steps on both sides', () => {
    const book = new SubagentTraceBook();
    let state = chatReducer(chatReducer(initialState, { type: 'SET_CURRENT_SESSION', id: 5 }), {
      type: 'ADD_MESSAGE',
      message: callCard('call-1'),
    });

    const writes = [
      ['chunk', 'thinking', 'plan', 1],
      ['chunk', 'content', 'TURN-ONE', 1],
      ['line', null, '⚡ compacting', 2],
      ['chunk', 'content', 'TURN-TWO', 2],
      ['line', null, '↻ Provider error (500)', 2],
    ];
    for (const [kind, type, text, turn] of writes) {
      if (kind === 'chunk') {
        book.appendChunk('call-1', 'research', type, text, turn);
        state = chatReducer(state, chunkAction({ chunkType: type, text, turn }));
      } else {
        book.appendLine('call-1', 'research', text, turn);
        state = chatReducer(state, {
          type: 'SUBAGENT_OUTPUT',
          toolCallId: 'call-1',
          agentId: 'research',
          message: text,
          turn,
        });
      }
    }
    // Drop the failed turn, as the route does.
    expect(book.dropTurn('call-1', 'research', 2)).toBe(true);
    state = chatReducer(state, {
      type: 'CLEAR_SUBAGENT_CONTENT',
      toolCallId: 'call-1',
      agentId: 'research',
      dropTurn: 2,
    });
    expect(tracesOf(state)).toStrictEqual(book.take('call-1'));
  });
});

describe('a compaction started in one conversation stays in it', () => {
  const onSessionSeven = () => {
    let state = chatReducer(initialState, { type: 'SET_CURRENT_SESSION', id: 7 });
    state = chatReducer(state, {
      type: 'COMPACT_PROGRESS',
      message: 'Summarising…',
      targetSessionId: 7,
    });
    // The user opens another conversation while it runs.
    return chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 9 });
  };

  test('progress aimed at the old conversation does not show in the new one', () => {
    let state = onSessionSeven();
    state = chatReducer(state, {
      type: 'COMPACT_PROGRESS',
      message: 'Distilling…',
      targetSessionId: 7,
    });
    expect(state.compactingPhases).toStrictEqual([]);
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 7 });
    expect(state.compactingPhases).toStrictEqual(['Summarising…', 'Distilling…']);
  });

  test('the receipt lands in the old conversation, not the one on screen', () => {
    let state = onSessionSeven();
    state = chatReducer(state, {
      type: 'ADD_MESSAGE',
      message: { role: 'system', content: '⚡ Conversation compacted' },
      targetSessionId: 7,
    });
    expect(state.messages).toStrictEqual([]);
    // Not kept: an idle conversation is reloaded when opened, and the saved
    // history never holds notices.
    state = chatReducer(state, { type: 'SET_CURRENT_SESSION', id: 7 });
    expect(state).toMatchObject({ messages: [], transcriptReleased: true });
  });
});

describe('PROMOTE_SESSION', () => {
  // The sidebar list is ordered by the server's `updated_at`, and the server
  // only learns that a conversation was used when the turn's messages are
  // WRITTEN — at the END of the turn. A conversation the user just prompted
  // in must jump to the top at once, not minutes later.
  const session = (id) => ({
    id,
    name: `conversation ${id}`,
    model: 'test-model',
    provider_id: null,
    compaction_model: null,
    compaction_provider_id: null,
    reasoning_effort: null,
    compaction_reasoning_effort: null,
    created_at: '2026-01-01 00:00:00',
    updated_at: '2026-01-01 00:00:00',
  });

  /** A list of three conversations, in the order the server returned them. */
  const withThreeSessions = () =>
    chatReducer(initialState, {
      type: 'SET_SESSIONS',
      sessions: [session(1), session(2), session(3)],
    });

  test('a conversation from the middle of the list goes to the top', () => {
    const state = chatReducer(withThreeSessions(), { type: 'PROMOTE_SESSION', sessionId: 2 });
    expect(state.sessions.map((s) => s.id)).toStrictEqual([2, 1, 3]);
  });

  test('the other conversations keep their relative order', () => {
    const state = chatReducer(withThreeSessions(), { type: 'PROMOTE_SESSION', sessionId: 3 });
    expect(state.sessions.map((s) => s.id)).toStrictEqual([3, 1, 2]);
  });

  test('a conversation that is already first is left alone', () => {
    const before = withThreeSessions();
    const after = chatReducer(before, { type: 'PROMOTE_SESSION', sessionId: 1 });
    // The SAME state object, so the sidebar does not re-render for nothing.
    expect(after).toBe(before);
    expect(after.sessions.map((s) => s.id)).toStrictEqual([1, 2, 3]);
  });

  test('a conversation that is not in the list is not added to it', () => {
    const before = withThreeSessions();
    const after = chatReducer(before, { type: 'PROMOTE_SESSION', sessionId: 99 });
    expect(after).toBe(before);
    expect(after.sessions.map((s) => s.id)).toStrictEqual([1, 2, 3]);
  });

  test("a brand-new chat's placeholder id is not promoted into the list", () => {
    const before = withThreeSessions();
    const after = chatReducer(before, { type: 'PROMOTE_SESSION', sessionId: -1 });
    expect(after).toBe(before);
    expect(after.sessions.map((s) => s.id)).toStrictEqual([1, 2, 3]);
  });

  test('the promoted row keeps its identity, so the row does not re-render', () => {
    const before = withThreeSessions();
    const after = chatReducer(before, { type: 'PROMOTE_SESSION', sessionId: 3 });
    expect(after.sessions[0]).toBe(before.sessions[2]);
  });
});

describe('an idle conversation does not keep its transcript', () => {
  const run = (state, ...actions) => actions.reduce(chatReducer, state);
  const go = (id) => ({ type: 'SET_CURRENT_SESSION', id });
  const add = (content, extra) => ({ type: 'ADD_MESSAGE', message: message(content), ...extra });
  const start = (sessionId) => ({ type: 'START_STREAMING', sessionId });
  const stop = (sessionId) => ({ type: 'STOP_STREAMING', sessionId });
  const contents = (messages) => messages.map((m) => m.content);

  test('leaving it drops the messages and keeps everything else', () => {
    const left = run(
      initialState,
      go(7),
      add('one'),
      { type: 'SET_ERROR', error: 'boom' },
      { type: 'SET_DONE_REASON', reason: 'length' },
      go(8)
    );
    expect(left.sessionStates.get(7)).toMatchObject({
      messages: [],
      transcriptReleased: true,
      error: 'boom',
      lastDoneReason: 'length',
    });

    const back = run(left, go(7));
    expect(back).toMatchObject({ messages: [], transcriptReleased: true, error: 'boom' });
    const loaded = run(back, {
      type: 'SET_MESSAGES',
      messages: [message('one')],
      targetSessionId: 7,
    });
    expect(loaded.transcriptReleased).toBe(false);
  });

  test('a conversation with a turn running keeps its own until the turn ends', () => {
    const away = run(initialState, go(7), start(7), add('one'), go(8));
    expect(contents(away.sessionStates.get(7).messages)).toEqual(['one']);
    expect(away.sessionStates.get(7).transcriptReleased).toBe(false);

    const ended = run(away, stop(7));
    expect(ended.sessionStates.get(7).messages).toEqual([]);
  });

  test('the end of a turn settles a steer draft before the transcript goes', () => {
    const state = run(
      initialState,
      go(7),
      start(7),
      {
        type: 'ADD_STEER_DRAFT',
        sessionId: 7,
        draft: { id: 's1', text: 'saved steer', target: 'main', copiesAtSend: 0 },
      },
      go(8),
      {
        type: 'SET_MESSAGES',
        messages: [{ ...message('saved steer'), role: 'user' }],
        targetSessionId: 7,
      },
      stop(7)
    );
    expect(state.steerRestoreTexts.has(7)).toBe(false);
    expect(state.sessionStates.get(7).messages).toEqual([]);
  });

  test('left while the message was being prepared, the turn still has the history', () => {
    const history = [message('earlier'), message('reply', 'assistant')];
    const state = run(
      initialState,
      go(7),
      add('earlier'),
      go(8),
      start(7),
      add('new prompt', { targetSessionId: 7, history }),
      go(7)
    );
    expect(contents(state.messages)).toEqual(['earlier', 'reply', 'new prompt']);
    expect(state.transcriptReleased).toBe(false);
  });

  test('a transcript that is held is not replaced by the sender copy', () => {
    const state = run(initialState, go(7), add('held'), add('new', { history: [] }));
    expect(contents(state.messages)).toEqual(['held', 'new']);
  });

  test('re-selecting the conversation on screen keeps its messages', () => {
    const before = run(initialState, go(7), add('one'));
    expect(run(before, go(7)).messages).toBe(before.messages);
  });

  test('however many are visited, none of the idle ones holds messages', () => {
    let state = initialState;
    for (let id = 1; id <= 20; id += 1) state = run(state, go(id), add(`in ${id}`));
    const held = [...state.sessionStates.values()].filter((slot) => slot.messages.length > 0);
    expect(held).toEqual([]);
    expect(releaseIdleTranscripts(state)).toBe(state);
  });

  test('unsent text goes back to its own conversation', () => {
    const state = run(
      initialState,
      { type: 'RESTORE_COMPOSER_TEXT', sessionId: 7, text: 'first' },
      { type: 'RESTORE_COMPOSER_TEXT', sessionId: 7, text: 'second' }
    );
    expect(state.steerRestoreTexts.get(7)).toBe('first\nsecond');
  });
});

describe('the send path', () => {
  const source = fs.readFileSync(
    new URL('../src/app/hooks/useChatStream.ts', import.meta.url),
    'utf8'
  );
  const send = source.slice(source.indexOf('const sendChatMessage'));
  const at = (text) => {
    const index = send.indexOf(text);
    expect(index).toBeGreaterThan(-1);
    return index;
  };

  test('the history and its released flag are both updated during render', () => {
    const refs = fs.readFileSync(
      new URL('../src/app/hooks/useStableRefs.ts', import.meta.url),
      'utf8'
    );
    const beforeEffects = refs.slice(0, refs.indexOf('useEffect(() => {'));
    expect(beforeEffects).toContain('messagesRef.current = state.messages;');
    expect(beforeEffects).toContain('transcriptReleasedRef.current = state.transcriptReleased;');
  });

  test('fetches a released history before building the request', () => {
    expect(at('await fetchSessionTranscript(')).toBeLessThan(at('JSON.stringify('));
  });

  test('marks the turn as streaming before adding the message, with the history', () => {
    expect(at("type: 'START_STREAMING'")).toBeLessThan(at("type: 'ADD_MESSAGE'"));
    expect(at('history: currentMessages')).toBeGreaterThan(at("type: 'ADD_MESSAGE'"));
    expect(at('JSON.stringify(')).toBeLessThan(at("type: 'START_STREAMING'"));
  });
});
