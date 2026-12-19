/**
 * The real chat route, in-process, with a scripted Ollama: a conversation is
 * never saved with a message in it twice. Temporary working directory.
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

import { enterScratchCwd } from './helpers/fakeOllama.mjs';

const MODEL = 'test-model';
const TOKEN = '<|endoftext|>';

let scratch;
let server;
let POST;
let loadSessionMessages;
let clearSetting;
let requestSteerMessage;
let notePath;
let config;
let onRequest = () => ({ content: 'OK' });

const writeConfig = (extra) =>
  fs.writeFileSync(path.join(scratch.dir, 'config.json'), JSON.stringify({ ...config, ...extra }));

beforeAll(async () => {
  scratch = enterScratchCwd('locopilot-duplicates');
  notePath = path.join(scratch.dir, 'note.txt');
  fs.writeFileSync(notePath, 'a note');
  server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/api/chat') {
        const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        const { tokens = 50, ...answer } = onRequest(body);
        const message = { role: 'assistant', content: '', ...answer };
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ message, done: false })}\n`);
        res.end(
          `${JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: tokens, eval_count: 5 })}\n`
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model_info: {}, capabilities: [], models: [] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  config = {
    providers: [{ id: 'fake', name: 'Fake', provider: 'ollama', baseUrl, model: MODEL }],
    model: MODEL,
    compactionModel: '',
    numCtx: 32_768,
    yolo: true,
    autoPruneToolResults: false,
    promptTimestamps: false,
    citeSources: false,
    webSearch: {},
  };
  writeConfig();
  ({ POST } = await import('../src/app/api/chat/route.ts'));
  ({ loadSessionMessages } = await import('../src/services/history.ts'));
  ({ clearSpecialTokenSettingCache: clearSetting } =
    await import('../src/services/specialTokenSetting.ts'));
  ({ requestSteerMessage } = await import('../src/app/lib/steerRegistry.ts'));
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
  scratch?.leave();
});

async function runTurn(messages, extra = {}) {
  const response = await POST(
    new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages, model: MODEL, providerId: 'fake', ...extra }),
    })
  );
  const text = await response.text();
  return { text, sessionId: Number(/"sessionId":(\d+)/.exec(text)?.[1]) };
}

const user = (content) => ({ role: 'user', content });

describe('a saved conversation', () => {
  test('is not duplicated when special-token stripping is switched on', async () => {
    writeConfig({ stripSpecialTokens: false });
    clearSetting();
    onRequest = () => ({ content: `${TOKEN}answer` });
    const { sessionId } = await runTurn([user('first')]);
    const page = loadSessionMessages(sessionId);
    expect(page.at(-1).content).toContain(TOKEN);

    writeConfig({ stripSpecialTokens: true });
    clearSetting();
    onRequest = () => ({ content: 'done' });
    await runTurn([...page, user('second')], { sessionId });

    expect(loadSessionMessages(sessionId).map((m) => m.content)).toEqual([
      'first',
      'answer',
      'second',
      'done',
    ]);
  });

  test('holds a steering message once when the turn compacts as it arrives', async () => {
    const filler = 'alpha beta gamma delta '.repeat(300);
    const history = [1, 2, 3, 4].flatMap((n) => [
      user(`question ${n} ${filler}`),
      { role: 'assistant', content: `answer ${n} ${filler}` },
    ]);
    let calls = 0;
    onRequest = (body) => {
      if ((body.tools ?? []).length === 0) return { content: 'SUMMARY' };
      calls += 1;
      if (calls > 1) return { content: 'done' };
      // The session this turn created is the newest one.
      for (let id = 1; id < 100; id += 1) requestSteerMessage(id, 'STEER NOW', 'main');
      return {
        tokens: 30_000,
        tool_calls: [{ id: 'r', function: { name: 'read_file', arguments: { path: notePath } } }],
      };
    };
    const { text, sessionId } = await runTurn([...history, user('go')]);

    expect(text).toContain('"phase":"compacting"');
    const saved = loadSessionMessages(sessionId);
    expect(saved.filter((m) => m.content === 'STEER NOW')).toHaveLength(1);
    expect(saved.at(-1).content).toBe('done');
  }, 60_000);

  test('keeps the ids of saved rows while a turn adds tool steps', async () => {
    const seen = [];
    let calls = 0;
    const turn = {};
    const read = (id) => ({
      tool_calls: [{ id, function: { name: 'read_file', arguments: { path: notePath } } }],
    });
    onRequest = (body) => {
      // A request without tools is not a step of the turn (title, summary).
      if ((body.tools ?? []).length === 0) return { content: 'OK' };
      calls += 1;
      if (turn.sessionId !== undefined) {
        seen.push(loadSessionMessages(turn.sessionId).map((m) => [m.id, m.role, m.content]));
      }
      if (calls === 1) return { content: 'ready' };
      if (calls < 4) return read(`r${calls}`);
      return { content: 'done' };
    };
    const { sessionId } = await runTurn([user('start')]);
    turn.sessionId = sessionId;
    await runTurn([...loadSessionMessages(sessionId), user('go')], { sessionId });

    // Calls 2, 3 and 4 are the steps of the second turn.
    const [first, second, third] = seen;
    expect(second.length).toBeGreaterThan(first.length);
    expect(second.slice(0, first.length)).toEqual(first);
    expect(third.slice(0, second.length)).toEqual(second);
    const saved = loadSessionMessages(sessionId);
    expect(saved.slice(0, third.length).map((m) => m.id)).toEqual(third.map(([id]) => id));
    expect(saved.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
    ]);
  });
});
