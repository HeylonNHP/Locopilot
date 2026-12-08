/**
 * Tests for `RequestPacer` (src/tools/web/requestPacer.ts): requests run one
 * at a time, in arrival order, with at least `minIntervalMs` between the end
 * of one and the start of the next; a cancelled wait never runs its task.
 *
 * Time is a manual clock: `sleep` moves it forward instead of waiting.
 */

import { describe, expect, test } from '@jest/globals';

import { WEB_SEARCH_MIN_REQUEST_INTERVAL_MS } from '../src/constants.ts';
import { duckDuckGoPacer, RequestPacer } from '../src/tools/web/requestPacer.ts';

/** A pacer on a manual clock, and a log of when each task started and ended. */
function pacedClock(minIntervalMs) {
  const clock = { now: 0 };
  const sleeps = [];
  const pacer = new RequestPacer({
    minIntervalMs,
    now: () => clock.now,
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      if (signal?.aborted) return true;
      clock.now += ms;
      return false;
    },
  });
  const log = [];
  /** A task that takes `durationMs` of clock time. */
  const task = (name, durationMs) => async () => {
    const start = clock.now;
    log.push({ name, event: 'start', at: start });
    await Promise.resolve();
    clock.now += durationMs;
    log.push({ name, event: 'end', at: clock.now });
    return name;
  };
  return { clock, sleeps, pacer, log, task };
}

describe('RequestPacer', () => {
  test('the first request starts at once', async () => {
    const { pacer, sleeps, task } = pacedClock(1000);
    await expect(pacer.run(task('a', 10))).resolves.toBe('a');
    expect(sleeps).toEqual([]);
  });

  test('requests run one at a time, in arrival order, with the gap between them', async () => {
    const { pacer, log, task } = pacedClock(1000);
    const results = await Promise.all([
      pacer.run(task('a', 200)),
      pacer.run(task('b', 300)),
      pacer.run(task('c', 100)),
    ]);
    expect(results).toEqual(['a', 'b', 'c']);
    expect(log.map((e) => `${e.name}:${e.event}@${e.at}`)).toEqual([
      'a:start@0',
      'a:end@200',
      'b:start@1200',
      'b:end@1500',
      'c:start@2500',
      'c:end@2600',
    ]);
  });

  test('the gap is measured from the end of the previous request, and only what is left is waited', async () => {
    const { clock, pacer, sleeps, task } = pacedClock(1000);
    await pacer.run(task('a', 50));
    clock.now += 400; // time passes with nothing queued
    await pacer.run(task('b', 50));
    expect(sleeps).toEqual([600]);
  });

  test('no wait once the gap has already passed', async () => {
    const { clock, pacer, sleeps, task } = pacedClock(1000);
    await pacer.run(task('a', 50));
    clock.now += 5000;
    await pacer.run(task('b', 50));
    expect(sleeps).toEqual([]);
  });

  test('a failed request still counts: the next one waits the gap after it', async () => {
    const { clock, pacer, sleeps } = pacedClock(1000);
    await expect(
      pacer.run(async () => {
        clock.now += 100;
        throw new Error('HTTP 500');
      })
    ).rejects.toThrow('HTTP 500');
    await pacer.run(async () => 'ok');
    expect(sleeps).toEqual([1000]);
  });

  test('an abort while waiting for the gap rejects and never runs the task', async () => {
    const { pacer, task } = pacedClock(1000);
    await pacer.run(task('a', 10));
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    await expect(
      pacer.run(async () => {
        ran = true;
      }, controller.signal)
    ).rejects.toThrow();
    expect(ran).toBe(false);
  });

  test('an abort while queued behind another request rejects, and the queue carries on', async () => {
    const { pacer, task } = pacedClock(0);
    let releaseFirst;
    const first = pacer.run(
      () =>
        new Promise((resolve) => {
          releaseFirst = () => resolve('first');
        })
    );
    const controller = new AbortController();
    let ran = false;
    const second = pacer.run(async () => {
      ran = true;
    }, controller.signal);
    const third = pacer.run(task('third', 1));
    controller.abort();
    await expect(second).rejects.toThrow();
    releaseFirst();
    await expect(first).resolves.toBe('first');
    await expect(third).resolves.toBe('third');
    expect(ran).toBe(false);
  });

  test('refuses a negative or non-finite interval', () => {
    expect(() => new RequestPacer({ minIntervalMs: -1 })).toThrow(RangeError);
    expect(() => new RequestPacer({ minIntervalMs: Number.NaN })).toThrow(RangeError);
  });

  test('the process-wide DuckDuckGo pacer exists and the interval is at least one second', () => {
    expect(duckDuckGoPacer).toBeInstanceOf(RequestPacer);
    expect(WEB_SEARCH_MIN_REQUEST_INTERVAL_MS).toBeGreaterThanOrEqual(1000);
  });
});
