/**
 * "Off" is off on every call: the main chat, a sub-agent, compaction, both
 * title paths and the prompt-loop judge and critic, driven through the real route handlers against a scripted
 * Ollama. Each request must carry `think: false`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

import { enterScratchCwd } from './helpers/fakeOllama.mjs';

const MODEL = 'test-model';

let scratch;
let server;
let chat;
let compact;
let title;
let requests;
let judged = 0;

/** Ask for one sub-agent on the main turn; answer everything else in text. */
function reply(body) {
  // The judge says no once, so that the critic runs too.
  if (body.messages.at(-1)?.content?.includes('Reply YES or NO.')) {
    judged += 1;
    return { content: judged === 1 ? 'NO' : 'YES' };
  }
  const tools = (body.tools ?? []).map((tool) => tool.function?.name);
  if (tools.includes('run_subagents') && body.messages.at(-1)?.role === 'user') {
    return {
      tool_calls: [
        {
          id: 'call_1',
          function: {
            name: 'run_subagents',
            arguments: { agents: [{ id: 'helper', prompt: 'look' }] },
          },
        },
      ],
    };
  }
  return { content: 'A short answer' };
}

beforeAll(async () => {
  scratch = enterScratchCwd('locopilot-reasoning-off');
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url !== '/api/chat') {
        res.end(JSON.stringify({ model_info: {}, capabilities: [], models: [] }));
        return;
      }
      const body = JSON.parse(raw);
      requests.push(body);
      const message = { role: 'assistant', content: '', ...reply(body) };
      const done = { done: true, prompt_eval_count: 50, eval_count: 5 };
      res.end(
        body.stream
          ? `${JSON.stringify({ message, done: false })}\n${JSON.stringify({ message: { role: 'assistant', content: '' }, ...done })}\n`
          : JSON.stringify({ message, ...done })
      );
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
      numCtx: 8192,
      yolo: true,
      // A file written before the checkbox was removed. It must not matter.
      thinkingEnabled: true,
    })
  );
  ({ POST: chat } = await import('../src/app/api/chat/route.ts'));
  ({ POST: compact } = await import('../src/app/api/compact/route.ts'));
  ({ POST: title } = await import('../src/app/api/title/route.ts'));
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
  scratch?.leave();
});

beforeEach(() => {
  requests = [];
});

async function post(handler, extra) {
  const response = await handler(
    new Request('http://localhost/api', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // `think: true` is what a tab opened before the change still sends.
      body: JSON.stringify({ model: MODEL, providerId: 'fake', think: true, ...extra }),
    })
  );
  return response.text();
}

const history = Array.from({ length: 14 }, (_, i) => ({
  role: i % 2 === 0 ? 'user' : 'assistant',
  content: `Message ${i}.\n${'detail to summarise, line after line\n'.repeat(60)}`,
}));

describe('a conversation on Off', () => {
  let sessionId;

  const expectAllOff = (atLeast) => {
    expect(requests.length).toBeGreaterThanOrEqual(atLeast);
    expect(requests.map((body) => body.think)).toEqual(requests.map(() => false));
  };

  test('main chat and sub-agent', async () => {
    const sse = await post(chat, { messages: [{ role: 'user', content: 'go' }] });
    sessionId = Number(/"sessionId":(\d+)/.exec(sse)[1]);
    // Main call, sub-agent call, main answer.
    expectAllOff(3);
  }, 60_000);

  test('the prompt-loop judge and critic', async () => {
    await post(chat, {
      messages: [{ role: 'user', content: 'go again' }],
      completionMode: 'prompt-loop',
      maxPromptLoopIterations: 2,
    });
    const asked = JSON.stringify(requests.map((body) => body.messages.at(-1)));
    expect(asked).toContain('Reply YES or NO.');
    expect(asked).toContain('Explain specifically what is missing');
    expectAllOff(3);
  }, 60_000);

  test('compaction', async () => {
    await post(compact, { messages: history, sessionId });
    expectAllOff(1);
  }, 60_000);

  test('the title route', async () => {
    await post(title, { messages: history.slice(0, 2), sessionId });
    expectAllOff(1);
  });
});
