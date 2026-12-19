/**
 * The real chat route, in-process, with a scripted Ollama: a prune made in one
 * turn is saved, keeps being applied in the next turn, leaves the original in
 * the database, and is logged. Temporary working directory, no network.
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

import { enterScratchCwd } from './helpers/fakeOllama.mjs';

const MODEL = 'test-model';
const BIG = 'alpha beta gamma delta '.repeat(400);

let scratch;
let server;
let POST;
let loadSessionMessages;
let notePath;
let requests;

/** Reads the note, lists, prunes the listed result, answers. */
function reply(body) {
  const messages = body.messages ?? [];
  const last = messages.at(-1);
  const call = (id, name, args) => ({
    tool_calls: [{ id, function: { name, arguments: args } }],
  });
  if ((body.tools ?? []).length === 0) return { content: 'T' };
  const names = body.tools.map((tool) => tool.function?.name);
  if (!names.includes('run_subagents')) {
    return last?.role === 'user'
      ? call('sub_list', 'manage_context', { action: 'list' })
      : { content: 'SUB-DONE' };
  }
  if (last?.role === 'user' && last.content === 'DELEGATE') {
    return call('call_sub', 'run_subagents', { agents: [{ id: 'helper', prompt: 'list it' }] });
  }
  if (last?.role === 'tool' && last.tool_call_id === 'call_sub') return { content: 'MAIN-DONE' };
  if (last?.role === 'user') {
    return last.content.includes('FIRST')
      ? call('call_read', 'read_file', { path: notePath })
      : { content: 'SECOND-DONE' };
  }
  const previous = messages.findLast((m) => m.role === 'assistant')?.tool_calls?.[0];
  if (previous?.function.name === 'read_file') {
    return call('call_list', 'manage_context', { action: 'list' });
  }
  if (last.content.startsWith('id | what')) {
    const id = /^(\S+\.result-\w+) \| result of read_file/m.exec(last.content)?.[1];
    return call('call_prune', 'manage_context', { action: 'prune', ids: [id] });
  }
  return { content: 'FIRST-DONE' };
}

beforeAll(async () => {
  scratch = enterScratchCwd('locopilot-pruning-route');
  notePath = path.join(scratch.dir, 'note.txt');
  fs.writeFileSync(notePath, BIG);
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
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model_info: {}, capabilities: [], models: [] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  fs.writeFileSync(
    path.join(scratch.dir, 'config.json'),
    JSON.stringify({
      providers: [{ id: 'fake', name: 'Fake', provider: 'ollama', baseUrl, model: MODEL }],
      model: MODEL,
      compactionModel: '',
      numCtx: 65_536,
      yolo: true,
      promptTimestamps: false,
      citeSources: false,
      webSearch: {},
    })
  );
  ({ POST } = await import('../src/app/api/chat/route.ts'));
  ({ loadSessionMessages } = await import('../src/services/history.ts'));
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

describe('manage_context through the chat route', () => {
  let sessionId;
  let saved;
  let secondRequest;

  beforeAll(async () => {
    ({ sessionId } = await runTurn([{ role: 'user', content: 'FIRST' }]));
    saved = loadSessionMessages(sessionId);
    // A stale client copy: it has the messages but none of the marks.
    const stale = saved.map(({ pruned: _pruned, ...message }) => message);
    const before = requests.length;
    await runTurn([...stale, { role: 'user', content: 'SECOND' }], { sessionId });
    secondRequest = requests.slice(before).find((body) => (body.tools ?? []).length > 0);
  }, 60_000);

  const readResult = (messages) => messages.find((m) => m.tool_call_id === 'call_read');

  test('the mark is saved and the original content is kept', () => {
    expect(readResult(saved).pruned).toEqual({ parts: { result: 'model' } });
    expect(readResult(saved).content).toContain('alpha beta gamma');
    expect(saved.at(-1).content).toBe('FIRST-DONE');
  });

  test('no message is added twice or lost', () => {
    expect(saved.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
    ]);
  });

  test('the next turn sends the stub, never the content or the mark', () => {
    const sent = JSON.stringify(secondRequest.messages);
    expect(sent).toContain('removed from context by you');
    expect(sent).not.toContain('alpha beta gamma delta alpha beta gamma delta');
    expect(sent).not.toContain('"pruned"');
    expect(readResult(loadSessionMessages(sessionId)).pruned).toBeDefined();
  });

  test('the list, the prune and the turn are logged, without any content', async () => {
    const { default: Database } = await import('better-sqlite3');
    const { DB_PATH } = await import('../src/services/paths.ts');
    const db = new Database(DB_PATH, { readonly: true });
    const rows = db.prepare('SELECT * FROM context_events ORDER BY id').all();
    db.close();
    expect(rows.map((row) => row.event)).toEqual(['list', 'prune', 'turn_end']);
    const prune = rows[1];
    expect(prune.session_id).toBe(sessionId);
    expect(prune.item_count).toBe(1);
    expect(prune.tokens_before - prune.tokens_after).toBeGreaterThan(500);
    expect(JSON.parse(rows[2].detail)).toMatchObject({ modelPrunes: 1, toolCalls: 3 });
    expect(JSON.stringify(rows)).not.toContain('alpha beta');
  });
});

/** An earlier turn that read a file: a call, its result and a reply. */
const readTurn = (n, content) => [
  { role: 'user', content: `question ${n}` },
  {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: `old_${n}`, function: { name: 'read_file', arguments: { path: notePath } } }],
  },
  { role: 'tool', content, tool_call_id: `old_${n}` },
  { role: 'assistant', content: `answer ${n}` },
];

async function eventRows(sessionId) {
  const { default: Database } = await import('better-sqlite3');
  const { DB_PATH } = await import('../src/services/paths.ts');
  const db = new Database(DB_PATH, { readonly: true });
  const rows = db
    .prepare('SELECT * FROM context_events WHERE session_id = ? ORDER BY id')
    .all(sessionId);
  db.close();
  return rows;
}

describe('the safety net before compaction', () => {
  test('stubs the oldest results instead of compacting', async () => {
    const huge = 'alpha beta gamma delta '.repeat(3000);
    const history = [
      ...[1, 2, 3, 4, 5].flatMap((n) => readTurn(n, huge)),
      ...[6, 7, 8].flatMap((n) => readTurn(n, `small ${n}`)),
    ];
    const before = requests.length;
    const { text, sessionId } = await runTurn([...history, { role: 'user', content: 'SECOND' }]);

    expect(text).not.toContain('"phase":"compacting"');
    const sent = requests.slice(before).find((body) => (body.tools ?? []).length > 0).messages;
    const results = sent.filter((m) => m.role === 'tool').map((m) => m.content);
    expect(results[0]).toContain('automatically to free room');
    expect(results.slice(-3)).toEqual(['small 6', 'small 7', 'small 8']);
    const stored = loadSessionMessages(sessionId).find((m) => m.role === 'tool');
    expect(stored.pruned).toEqual({ parts: { result: 'auto' } });
    expect(stored.content).toBe(huge);
    const rows = await eventRows(sessionId);
    expect(rows.map((row) => row.event)).toEqual(['auto_stub']);
  }, 60_000);
});

describe('a sub-agent', () => {
  test('sees only its own history, never the parent’s', async () => {
    const before = requests.length;
    const { sessionId } = await runTurn([
      ...readTurn(1, BIG),
      { role: 'user', content: 'DELEGATE' },
    ]);
    const listing = requests
      .slice(before)
      .flatMap((body) => body.messages)
      .find((m) => m.tool_call_id === 'sub_list')?.content;

    expect(listing).toContain('Nothing worth removing');
    const rows = await eventRows(sessionId);
    expect(rows.find((row) => row.event === 'list').agent_id).toBe('helper');
  }, 60_000);
});
