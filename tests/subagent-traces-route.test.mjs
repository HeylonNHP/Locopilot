/**
 * The chat route, end to end, for a turn that calls `run_subagents`.
 *
 * WHY: every other test of the traces covers one piece (the book, the reducer,
 * the database, the migration). What none of them can show is that the route
 * wires the pieces together: the call id reaching the SSE events, the sink
 * filing text under it, and the trace being saved ON the tool message that
 * answers the call — in order, in the database, with no `subagent_log` row.
 *
 * The route's real `POST` handler is called in-process, in a TEMPORARY working
 * directory (the config and the database are `process.cwd()`-relative, so the
 * scratch directory is entered before anything is imported). The provider is a
 * scripted Ollama on 127.0.0.1: the main model asks for `run_subagents`, the
 * sub-agent answers, the main model finishes. No network, no real model.
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

import { enterScratchCwd } from './helpers/fakeOllama.mjs';

/** The reply text of a saved trace: its text steps, joined. */
const replyTextOf = (trace) =>
  (trace?.steps ?? [])
    .filter((step) => step.kind === 'text')
    .map((step) => step.text)
    .join('');

const MODEL = 'test-model';
const SUBAGENT_TEXT = 'SUBAGENT-FOUND-IT';
/** What the sub-agent's `read_file` call reads, so its tool card has a real result. */
const NOTE_TEXT = 'NOTE-CONTENT-FOR-THE-CARD';
let notePath;
const FINAL_TEXT = 'ALL-DONE';

let scratch;
let server;
let baseUrl;
let POST;
let POST_COMPACT;
let loadSessionMessages;
let applySubagentStepEvent;
let withoutSubagentTraces;
let requests;

/** The scripted provider: told apart by what the request carries. */
function reply(body) {
  const messages = body.messages ?? [];
  const toolNames = (body.tools ?? []).map((tool) => tool.function?.name);
  const last = messages.at(-1);
  // A turn that must not start another batch asks for a plain answer.
  if (JSON.stringify(messages).includes('JUST-ANSWER') && last?.role === 'user') {
    return { content: FINAL_TEXT };
  }
  if (toolNames.includes('run_subagents') && last?.role === 'user') {
    return {
      tool_calls: [
        {
          // Real Ollama assigns the call an id; a tool result without one is
          // display-only by design and is never saved.
          id: 'call_run_subagents_1',
          function: {
            name: 'run_subagents',
            arguments: { agents: [{ id: 'researcher', prompt: 'find the thing' }] },
          },
        },
      ],
    };
  }
  // A sub-agent (its request carries tools, but not run_subagents) first reads
  // a file — a real, read-only tool, so its trace has a tool card — and then
  // answers.
  const isSubagent = !toolNames.includes('run_subagents') && toolNames.length > 0;
  if (isSubagent && last?.role === 'user') {
    return {
      tool_calls: [
        { id: 'call_read_1', function: { name: 'read_file', arguments: { path: notePath } } },
      ],
    };
  }
  if (isSubagent) return { content: SUBAGENT_TEXT };
  if (last?.role === 'tool') return { content: FINAL_TEXT };
  return { content: 'T' };
}

beforeAll(async () => {
  scratch = enterScratchCwd('locopilot-traces-route');
  notePath = path.join(scratch.dir, 'note.txt');
  fs.writeFileSync(notePath, NOTE_TEXT);
  requests = [];
  server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/api/chat') {
        const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        requests.push(body);
        const message = { role: 'assistant', content: '', ...reply(body) };
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ message, done: false })}\n`);
        res.end(
          `${JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 50, eval_count: 5 })}\n`
        );
        return;
      }
      // Model probes (/api/show, /api/tags, /api/ps): nothing to say.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model_info: {}, capabilities: [], models: [] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  fs.writeFileSync(
    path.join(scratch.dir, 'config.json'),
    JSON.stringify({
      providers: [{ id: 'fake', name: 'Fake', provider: 'ollama', baseUrl, model: MODEL }],
      model: MODEL,
      compactionModel: '',
      numCtx: 32_768,
      chatTimeoutMs: 20_000,
      yolo: true,
      thinkingEnabled: false,
      promptTimestamps: false,
      citeSources: false,
      redactSecrets: true,
      webSearch: {},
      completionMode: 'normal',
      maxPromptLoopIterations: 3,
    })
  );

  ({ POST } = await import('../src/app/api/chat/route.ts'));
  ({ POST: POST_COMPACT } = await import('../src/app/api/compact/route.ts'));
  ({ loadSessionMessages } = await import('../src/services/history.ts'));
  ({ applySubagentStepEvent } = await import('../src/services/subagentSteps.ts'));
  ({ withoutSubagentTraces } = await import('../src/app/lib/requestMessages.ts'));
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
  scratch?.leave();
});

/** Parse an SSE body into `[event, data]` pairs. */
function parseSse(text) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((frame) => {
      const event = /^event: (.*)$/m.exec(frame)?.[1];
      const data = /^data: (.*)$/m.exec(frame)?.[1];
      return [event, data === undefined ? undefined : JSON.parse(data)];
    });
}

async function runTurn(extra = {}) {
  const response = await POST(
    new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'research it' }],
        model: MODEL,
        providerId: 'fake',
        ...extra,
      }),
    })
  );
  return parseSse(await response.text());
}

describe('a turn that calls run_subagents', () => {
  let events;
  let sessionId;
  let saved;

  beforeAll(async () => {
    events = await runTurn();
    sessionId = events.find(([event]) => event === 'session_created')?.[1]?.sessionId;
    saved = loadSessionMessages(sessionId);
  }, 60_000);

  test('the turn completes with the main model’s final answer', () => {
    expect(events.some(([event]) => event === 'error')).toBe(false);
    expect(events.some(([event]) => event === 'done')).toBe(true);
    expect(saved.at(-1)).toMatchObject({ role: 'assistant', content: FINAL_TEXT });
  });

  test('the live events carry the id of the call they belong to', () => {
    const callId = events.find(([event]) => event === 'tool_call')?.[1]?.toolCallId;
    expect(typeof callId).toBe('string');
    const subagentEvents = events.filter(([event]) => event?.startsWith('subagent_'));
    expect(subagentEvents.length).toBeGreaterThan(0);
    for (const [event, data] of subagentEvents) {
      expect(data.toolCallId).toBe(callId);
      expect(data.agentId).toBe('researcher');
      // Every write of the agent names the turn it belongs to (Phase 1 steps).
      if (event === 'subagent_chunk' || event === 'subagent_output') {
        expect(Number.isInteger(data.turn) && data.turn >= 1).toBe(true);
      }
    }
  });

  test('the trace is saved ON the tool message that answers the call', () => {
    const tool = saved.find((message) => message.role === 'tool');
    expect(tool).toBeDefined();
    expect(tool.subagentTraces).toHaveLength(1);
    expect(tool.subagentTraces[0].agentId).toBe('researcher');
    // Saved as steps, with no flat text alongside (the owner's decision, D1).
    expect(replyTextOf(tool.subagentTraces[0])).toContain(SUBAGENT_TEXT);
    expect(tool.subagentTraces[0]).not.toHaveProperty('content');
    // The id the events announced is the id of the saved result.
    const callId = events.find(([event]) => event === 'tool_call')?.[1]?.toolCallId;
    expect(tool.tool_call_id).toBe(callId);
  });

  test('the sub-agent’s tool call is saved as a card with its full result', () => {
    const tool = saved.find((message) => message.role === 'tool');
    const card = tool.subagentTraces[0].steps.find((step) => step.kind === 'tool');
    expect(card).toMatchObject({ kind: 'tool', turn: 1, callId: '1.0', name: 'read_file' });
    expect(JSON.parse(card.arguments)).toStrictEqual({ path: notePath });
    expect(card.result.isError).toBe(false);
    expect(card.result.text).toContain(NOTE_TEXT);
  });

  test('the trace the page built from the live events equals the saved trace', () => {
    // The page applies every sub-agent event with the same rule the server
    // used for the saved trace; rebuilding it here must give the same steps.
    const callId = events.find(([event]) => event === 'tool_call')?.[1]?.toolCallId;
    let live = [];
    for (const [event, data] of events) {
      if (data?.toolCallId !== callId || data?.agentId !== 'researcher') continue;
      let step;
      switch (event) {
        case 'subagent_chunk': {
          step = { kind: 'chunk', type: data.type, text: data.text, turn: data.turn };

          break;
        }
        case 'subagent_output': {
          step = {
            kind: 'line',
            text: data.message,
            turn: data.turn,
            ...(data.tone ? { tone: data.tone } : {}),
            ...(data.nestedCallId === undefined ? {} : { callId: data.nestedCallId }),
          };

          break;
        }
        case 'subagent_tool_call': {
          step = {
            kind: 'toolStart',
            callId: data.nestedCallId,
            name: data.name,
            arguments: data.arguments,
            turn: data.turn,
          };

          break;
        }
        case 'subagent_tool_result': {
          step = { kind: 'toolResult', callId: data.nestedCallId, result: data.result };

          break;
        }
        case 'clear_subagent': {
          step = { kind: 'dropTurn', turn: data.dropTurn };

          break;
        }
        // No default
      }
      if (step) live = applySubagentStepEvent(live, step);
    }
    const tool = saved.find((message) => message.role === 'tool');
    expect(live.some((step) => step.kind === 'tool')).toBe(true);
    expect(tool.subagentTraces[0].steps).toStrictEqual(live);
  });

  test('the saved trace carries the last context reading the live event sent', () => {
    const callId = events.find(([event]) => event === 'tool_call')?.[1]?.toolCallId;
    const readings = events.filter(
      ([event, data]) => event === 'subagent_context' && data.toolCallId === callId
    );
    expect(readings.length).toBeGreaterThan(0);
    const { usedTokens, windowTokens, compactAtTokens } = readings.at(-1)[1];
    const trace = saved.find((message) => message.role === 'tool').subagentTraces[0];
    expect(trace.contextUsage).toStrictEqual({ usedTokens, windowTokens, compactAtTokens });
  });

  test('the saved trace marks the turn of the final report, as the live event did (Phase 3)', () => {
    const callId = events.find(([event]) => event === 'tool_call')?.[1]?.toolCallId;
    const finals = events.filter(([event]) => event === 'subagent_final');
    expect(finals).toHaveLength(1);
    expect(finals[0][1]).toMatchObject({ toolCallId: callId, agentId: 'researcher' });
    const trace = saved.find((message) => message.role === 'tool').subagentTraces[0];
    expect(trace.finalTurn).toBe(finals[0][1].turn);
    // The marked turn is the one whose text is the report the parent read.
    const reportText = trace.steps
      .filter((step) => step.kind === 'text' && step.turn === trace.finalTurn)
      .map((step) => step.text)
      .join('');
    expect(reportText).toContain(SUBAGENT_TEXT);
    // Turn 1 called read_file, so the report is a LATER turn.
    expect(trace.finalTurn).toBeGreaterThan(1);
  });

  test('the saved order is user, call, result, answer — no separate log row', () => {
    expect(saved.map((message) => message.role)).toStrictEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ]);
  });

  test('no request to the provider ever carried the traces', () => {
    expect(requests.length).toBeGreaterThanOrEqual(3);
    const sent = JSON.stringify(requests);
    expect(sent).not.toContain('subagentTraces');
  });
});

describe('a later turn posted WITHOUT the traces (what the page sends)', () => {
  // The page no longer sends sub-agent traces back (`withoutSubagentTraces`):
  // they can hold whole web pages, and the route keeps its own saved copy of
  // every message it already has. This pins that the saved trace survives.
  test('the saved trace, tool card included, is still on its call', async () => {
    const first = await runTurn();
    const sessionId = first.find(([event]) => event === 'session_created')?.[1]?.sessionId;
    const turn = loadSessionMessages(sessionId);
    const before = turn.find((message) => message.role === 'tool').subagentTraces;
    expect(before[0].steps.some((step) => step.kind === 'tool')).toBe(true);

    const posted = withoutSubagentTraces(turn);
    expect(posted.some((message) => message.subagentTraces !== undefined)).toBe(false);
    const events = await runTurn({
      sessionId,
      messages: [...posted, { role: 'user', content: 'JUST-ANSWER: thanks' }],
    });
    expect(events.some(([event]) => event === 'error')).toBe(false);

    const after = loadSessionMessages(sessionId);
    expect(after.filter((message) => message.role === 'tool')).toHaveLength(1);
    expect(after.find((message) => message.role === 'tool').subagentTraces).toStrictEqual(before);
    expect(after.at(-1)).toMatchObject({ role: 'assistant', content: FINAL_TEXT });
  }, 60_000);
});

describe('a manual /compact after that turn', () => {
  // The original bug: /compact took every sub-agent log out of the history,
  // compacted the rest, and put the logs back at the END of the conversation —
  // after the model's final answer. Now the trace is on its tool message, so
  // there is nothing to put back.
  const lines = (label, count) =>
    Array.from({ length: count }, (_, i) => `${label} line ${i}: value=${i * 7919}`).join('\n');

  test('the trace stays on its call, and no trace trails the final answer', async () => {
    const events = await runTurn();
    const sessionId = events.find(([event]) => event === 'session_created')?.[1]?.sessionId;
    const turn = loadSessionMessages(sessionId);
    const finalTurn = turn.find((message) => message.role === 'tool').subagentTraces[0].finalTurn;
    expect(finalTurn).toBeGreaterThan(0);

    // Older chatter first, so the sub-agent turn is the RECENT part that is kept.
    const older = Array.from({ length: 14 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Message ${i + 1}.\n${lines(`older${i}`, 14)}`,
    }));

    const response = await POST_COMPACT(
      new Request('http://localhost/api/compact', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          messages: [...older, ...turn],
          model: MODEL,
          providerId: 'fake',
          sessionId,
        }),
      })
    );
    const compacted = parseSse(await response.text());
    expect(compacted.find(([event]) => event === 'error')).toBeUndefined();
    expect(compacted.some(([event]) => event === 'compact')).toBe(true);

    const after = loadSessionMessages(sessionId);
    const tool = after.find((message) => message.role === 'tool');
    expect(tool?.subagentTraces?.[0]?.agentId).toBe('researcher');
    expect(replyTextOf(tool?.subagentTraces?.[0])).toContain(SUBAGENT_TEXT);
    // The final report's mark survives the compaction (Phase 3).
    expect(tool?.subagentTraces?.[0]?.finalTurn).toBe(finalTurn);
    // The conversation still ends with the model's own answer, not with a log.
    expect(after.at(-1)).toMatchObject({ role: 'assistant', content: FINAL_TEXT });
    // And the compacted history the page receives carries the same trace.
    const sent = compacted.find(([event]) => event === 'compact')[1].messages;
    expect(sent.find((message) => message.role === 'tool')?.subagentTraces).toHaveLength(1);
  }, 60_000);
});

describe('auto-compaction in the middle of a later turn', () => {
  // The other half of the original bug: the chat route replaced the stored
  // history with an array that never held the logs, so auto-compact DELETED
  // them. Now the traces are on the tool messages the array does hold.
  const lines = (label, count) =>
    Array.from({ length: count }, (_, i) => `${label} line ${i}: value=${i * 7919}`).join('\n');

  test('a preserved tool message keeps its trace through an automatic compaction', async () => {
    const first = await runTurn();
    const sessionId = first.find(([event]) => event === 'session_created')?.[1]?.sessionId;
    const turn = loadSessionMessages(sessionId);
    const finalTurn = turn.find((message) => message.role === 'tool').subagentTraces[0].finalTurn;
    expect(finalTurn).toBeGreaterThan(0);

    // About 15,000 tokens of older chatter on top of the system prompt and tool
    // schemas (about 14,000) crosses the 32,768-token window's compaction
    // trigger before the next model call. The window is sized so that the
    // system prompt growing by a tool does not decide whether the sub-agent's
    // tool message survives the trim.
    const older = Array.from({ length: 80 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Message ${i + 1}.\n${lines(`older${i}`, 14)}`,
    }));

    const events = await runTurn({
      sessionId,
      messages: [...older, ...turn, { role: 'user', content: 'JUST-ANSWER: thanks' }],
    });

    expect(events.some(([event]) => event === 'error')).toBe(false);
    // The branch proof: the automatic compaction really ran.
    expect(events.some(([event]) => event === 'compact')).toBe(true);

    const after = loadSessionMessages(sessionId);
    const tool = after.find((message) => message.role === 'tool');
    expect(replyTextOf(tool?.subagentTraces?.[0])).toContain(SUBAGENT_TEXT);
    // The final report's mark survives the automatic compaction (Phase 3).
    expect(tool?.subagentTraces?.[0]?.finalTurn).toBe(finalTurn);
    expect(after.at(-1)).toMatchObject({ role: 'assistant', content: FINAL_TEXT });
  }, 60_000);
});
