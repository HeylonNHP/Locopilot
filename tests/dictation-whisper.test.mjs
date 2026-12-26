/**
 * The in-browser Whisper engine: the provider (with a fake recorder and engine),
 * the shared engine (with a fake worker) and the route that serves its files.
 * No GPU, microphone or model is used.
 */

import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBrowserWhisperProvider } from '../src/services/dictation/browserWhisperProvider.ts';
import { installPollKick } from '../src/services/dictation/whisper/pollKick.ts';
import { createWhisperEngine } from '../src/services/dictation/whisper/whisperEngine.ts';

const tick = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setUp({ findProblem = async () => null, createFails } = {}) {
  const finals = [];
  const statuses = [];
  const jobs = [];
  const recorders = [];
  const engine = {
    isLoaded: () => true,
    load: async () => {},
    setUnloadMinutes: jest.fn(),
    transcribe: jest.fn((audio, vocabulary, language) => {
      const job = { ...deferred(), audio, vocabulary, language };
      jobs.push(job);
      return job.promise;
    }),
  };
  const createRecorder = async (handlers) => {
    if (createFails) throw createFails;
    const recorder = {
      handlers,
      // What `stop()` still hands over, as the real recorder does.
      last: null,
      start: jest.fn(async () => {}),
      stop: jest.fn(async () => {
        if (recorder.last) handlers.onSegment(recorder.last);
      }),
      destroy: jest.fn(async () => {}),
    };
    recorders.push(recorder);
    return recorder;
  };
  const provider = createBrowserWhisperProvider(
    {
      onInterim: () => {},
      onFinal: (text) => finals.push(text),
      onStatus: ({ status }) => statuses.push(status),
    },
    {
      engine,
      createRecorder,
      findProblem,
      getSettings: () => ({ vocabulary: 'Ollama.', unloadMinutes: 3 }),
    }
  );
  const listen = async () => {
    await provider.prepare('en-AU');
    provider.start('en-AU');
    await tick();
    return recorders.at(-1);
  };
  return { provider, engine, jobs, recorders, finals, statuses, listen };
}

const audio = (seconds = 1) => new Float32Array(seconds * 16_000);

describe('browser Whisper provider', () => {
  test('transcribes each phrase in order with the vocabulary and language', async () => {
    const t = setUp();
    const recorder = await t.listen();
    recorder.handlers.onSegment(audio());
    recorder.handlers.onSegment(audio());
    await tick();
    expect(t.jobs).toHaveLength(1);
    expect(t.jobs[0]).toMatchObject({ vocabulary: 'Ollama.', language: 'en' });
    t.jobs[0].resolve('first');
    await tick();
    t.jobs[1].resolve('second');
    await tick();
    expect(t.finals).toEqual(['first', 'second']);
    expect(t.engine.setUnloadMinutes).toHaveBeenCalledWith(3);
  });

  test('stop delivers the unfinished phrase, then reports ready', async () => {
    const t = setUp();
    const recorder = await t.listen();
    recorder.last = audio();
    t.provider.stop();
    await tick();
    expect(t.statuses.at(-1)).toBe('transcribing');
    t.jobs[0].resolve('the end');
    await tick();
    expect(t.finals).toEqual(['the end']);
    expect(t.statuses.at(-1)).toBe('ready');
  });

  test('abort releases the microphone and drops text still to come', async () => {
    const t = setUp();
    const recorder = await t.listen();
    recorder.handlers.onSegment(audio());
    await tick();
    t.provider.abort();
    t.jobs[0].resolve('too late');
    await tick();
    expect(recorder.destroy).toHaveBeenCalled();
    expect(t.finals).toEqual([]);
  });

  test('splits a phrase longer than Whisper can read', async () => {
    const t = setUp();
    const recorder = await t.listen();
    recorder.handlers.onSegment(audio(60));
    for (let i = 0; i < 3; i++) {
      await tick();
      t.jobs[i].resolve(`part ${i}`);
    }
    await tick();
    expect(t.jobs.map((job) => job.audio.length / 16_000)).toEqual([28, 28, 4]);
  });

  test('a failed transcription ends the recording with a message', async () => {
    const t = setUp();
    const recorder = await t.listen();
    recorder.handlers.onSegment(audio());
    await tick();
    t.jobs[0].reject(new Error('device lost'));
    await tick();
    expect(recorder.destroy).toHaveBeenCalled();
    expect(t.statuses.at(-1)).toBe('error');
  });

  test('reports a browser that cannot run it, without loading anything', async () => {
    const t = setUp({ findProblem: async () => 'no WebGPU' });
    await expect(t.provider.prepare('en')).resolves.toBe(false);
    expect(t.statuses).toEqual(['unsupported']);
  });

  test('reports a refused microphone', async () => {
    const t = setUp({
      createFails: Object.assign(new Error('denied'), { name: 'NotAllowedError' }),
    });
    await t.listen();
    expect(t.statuses.at(-1)).toBe('error');
  });

  test('a stop before the microphone opens releases it', async () => {
    const t = setUp();
    t.provider.start('en');
    t.provider.stop();
    await tick();
    expect(t.recorders[0].destroy).toHaveBeenCalled();
    expect(t.recorders[0].start).not.toHaveBeenCalled();
  });
});

describe('Whisper engine', () => {
  function setUpEngine() {
    const workers = [];
    const timers = [];
    const engine = createWhisperEngine({
      createWorker: () => {
        const listeners = {};
        const worker = {
          posted: [],
          terminate: jest.fn(),
          addEventListener: (type, fn) => (listeners[type] = fn),
          postMessage: (message) => worker.posted.push(message),
          reply: (extra) =>
            listeners.message({ data: { seq: worker.posted.at(-1).seq, ...extra } }),
        };
        workers.push(worker);
        return worker;
      },
      setTimeout: (fn, ms) => timers.push({ fn, ms }) - 1,
      clearTimeout: (handle) => (timers[handle].cancelled = true),
    });
    return { engine, workers, timers };
  }

  test('keeps one worker and unloads it after the idle time', async () => {
    const { engine, workers, timers } = setUpEngine();
    engine.setUnloadMinutes(2);
    const loading = engine.load();
    await tick();
    workers[0].reply({});
    await loading;
    expect(engine.isLoaded()).toBe(true);
    const timer = timers.at(-1);
    expect(timer.ms).toBe(120_000);
    timer.fn();
    expect(workers[0].terminate).toHaveBeenCalled();
    expect(engine.isLoaded()).toBe(false);
  });

  test('never unloads when the time is 0', async () => {
    const { engine, workers, timers } = setUpEngine();
    engine.setUnloadMinutes(0);
    const loading = engine.load();
    await tick();
    workers[0].reply({});
    await loading;
    expect(timers).toHaveLength(0);
  });

  test('starts a new worker after an error', async () => {
    const { engine, workers } = setUpEngine();
    const first = engine.transcribe(audio(), '', 'en');
    await tick();
    workers[0].reply({ error: 'device lost' });
    await expect(first).rejects.toThrow('device lost');
    const second = engine.transcribe(audio(), '', 'en');
    await tick();
    workers[1].reply({ text: 'ok' });
    await expect(second).resolves.toBe('ok');
  });
});

describe('Firefox poll workaround', () => {
  test('submits nothing to the device only while a read is pending', async () => {
    const submit = jest.fn();
    const read = deferred();
    const adapter = { requestDevice: async () => ({ queue: { submit } }) };
    const buffer = { mapAsync: () => read.promise };
    const scheduled = [];
    installPollKick({ adapter, buffer }, (fn) => scheduled.push(fn));
    await adapter.requestDevice();

    const result = buffer.mapAsync();
    scheduled.shift()();
    scheduled.shift()();
    expect(submit).toHaveBeenCalledTimes(2);

    read.resolve('mapped');
    await expect(result).resolves.toBe('mapped');
    scheduled.shift()();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(scheduled).toHaveLength(0);
  });
});

describe('GET /api/speech-assets', () => {
  let dir;
  let GET;
  let cwd;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'speech-assets-'));
    mkdirSync(path.join(dir, 'models', 'speech', 'runtime'), { recursive: true });
    writeFileSync(path.join(dir, 'models', 'speech', 'runtime', 'setup.json'), '{}');
    writeFileSync(path.join(dir, 'models', 'secret.json'), '{}');
    cwd = jest.spyOn(process, 'cwd').mockReturnValue(dir);
    ({ GET } = await import('../src/app/api/speech-assets/[...path]/route.ts'));
  });

  afterAll(() => {
    cwd.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = (...segments) => GET(null, { params: Promise.resolve({ path: segments }) });

  test('serves a file of the speech folder', async () => {
    const response = await get('runtime', 'setup.json');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    await expect(response.text()).resolves.toBe('{}');
  });

  test.each([[['..', 'secret.json']], [['runtime']], [['missing.json']]])(
    'refuses %j',
    async (segments) => {
      const response = await get(...segments);
      expect(response.status).toBe(404);
    }
  );
});
