/**
 * The turn bumps the conversation's stamp BEFORE the model is called.
 *
 * WHY this exists: the sidebar is ordered by `sessions.updated_at`, and the
 * client promotes the conversation it just prompted to the top the moment
 * the turn starts (`PROMOTE_SESSION` in src/app/lib/chatStore.ts). That is
 * only safe while the turn runs if the SERVER moves the stamp at the same
 * moment — otherwise the list refresh at the end of the turn (or a reload
 * mid-turn, or another tab's refresh) would put the row back where it was.
 *
 * The write that does it is the turn's FIRST write: the merge of the
 * client's messages into the stored conversation, which happens before the
 * model is called. The turn's LAST write — the assistant's reply — happens
 * minutes later, and a conversation that only moved then would sit at the
 * bottom of the list for the whole turn.
 *
 * The provider here READS the stamp as it is asked for a reply, which is
 * exactly the moment between the two writes: the merge has happened and
 * the reply has not.
 *
 * ISOLATION: the database and the config are `process.cwd()`-relative, so
 * this script `process.chdir`s into a fresh `mkdtemp` BEFORE importing
 * anything (see `enterScratchCwd` in tests/helpers/fakeOllama.mjs).
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

import { enterScratchCwd } from './helpers/fakeOllama.mjs';

const MODEL = 'test-model';

/** The selection a conversation is created with. */
const TEST_SELECTION = {
  model: MODEL,
  providerId: 'fake',
  compaction: { kind: 'inherit-default' },
};

let scratch;
let server;
let baseUrl;
let POST;
let createSession;
let listSessions;
let updateSessionMessages;

/**
 * The order of the list, read at the moment the provider was asked for a
 * reply. One entry per `/api/chat` call.
 */
const ordersAtCall = [];

/** A user prompt — the message the turn is given. */
const aPrompt = (text) => [{ role: 'user', content: text }];

beforeAll(async () => {
  scratch = enterScratchCwd('locopilot-session-order-turn');
  server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/api/chat') {
        // The provider is being asked for a reply: the turn's first write
        // (the merge of the client's messages) has already happened, and the
        // reply has not been written yet. Read the list at that moment.
        ordersAtCall.push(listSessions().map((session) => session.id));
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(
          `${JSON.stringify({ message: { role: 'assistant', content: 'T' }, done: false })}\n`
        );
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
      numCtx: 8192,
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
  ({ createSession, listSessions, updateSessionMessages } =
    await import('../src/services/history.ts'));
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
  scratch?.leave();
});

describe('the stamp of a conversation being answered', () => {
  test('a turn moves the conversation to the top before the reply is written', async () => {
    // The conversation is created and then left alone, so it sits behind
    // whatever else is in the list. The OTHER conversation is written after
    // it, so it is the more recent one.
    const sid = createSession('historic', TEST_SELECTION);
    updateSessionMessages(sid, aPrompt('earlier'), null);
    const before = listSessions().find((session) => session.id === sid).updated_at;

    const other = createSession('other', TEST_SELECTION);
    updateSessionMessages(other, aPrompt('other'), null);
    expect(listSessions()[0].id).toBe(other);

    // A turn in the same conversation.
    const response = await POST(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          messages: aPrompt('a new prompt'),
          model: MODEL,
          providerId: 'fake',
          sessionId: sid,
        }),
      })
    );
    await response.text();

    expect(ordersAtCall.length).toBeGreaterThan(0);
    // At the moment the model was asked for a reply — after the merge of
    // the client's messages and before the reply was written — the
    // conversation was ALREADY first in the list. That is what makes the
    // client's optimistic promotion agree with the server's order for the
    // whole turn.
    expect(ordersAtCall[0][0]).toBe(sid);

    const after = listSessions().find((session) => session.id === sid).updated_at;
    expect(after).not.toBe(before);
  }, 30_000);
});
