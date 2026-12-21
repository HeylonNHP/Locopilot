/**
 * Daily debug-log files and their retention (src/services/logFiles.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createDailyLogStream,
  dailyLogName,
  purgeExpiredLogs,
  readLogRetentionDays,
} from '../src/services/logFiles.ts';
import { parseLogRetentionInput } from '../src/services/logRetention.ts';

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'loco-logs-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const touch = (name) => writeFileSync(path.join(dir, name), 'x');

test('the file is named after the local day', () => {
  expect(dailyLogName(new Date(2026, 0, 5, 23, 59))).toBe('locopilot-debug-2026-01-05.log');
});

describe('purgeExpiredLogs', () => {
  const now = new Date(2026, 2, 2, 12);

  test('keeps the newest N calendar days, today included, across a month boundary', () => {
    for (const day of ['02-27', '02-28', '03-01', '03-02'])
      touch(`locopilot-debug-2026-${day}.log`);
    expect(purgeExpiredLogs({ dir, days: 3, now })).toEqual(['locopilot-debug-2026-02-27.log']);
    expect(readdirSync(dir)).toHaveLength(3);
  });

  test('never touches anything that is not a daily log file', () => {
    const others = [
      'locopilot-debug.log',
      'notes-2020-01-01.log',
      'locopilot-debug-2020-01-01.log.bak',
    ];
    others.forEach(touch);
    mkdirSync(path.join(dir, 'locopilot-debug-2020-01-01.log'));
    expect(purgeExpiredLogs({ dir, days: 1, now })).toEqual([]);
    expect(readdirSync(dir)).toHaveLength(others.length + 1);
  });

  test('0 keeps everything', () => {
    touch('locopilot-debug-2000-01-01.log');
    expect(purgeExpiredLogs({ dir, days: 0, now })).toEqual([]);
  });
});

describe('readLogRetentionDays', () => {
  test.each([
    ['{}', 30],
    ['{"logRetentionDays":7}', 7],
    ['{"logRetentionDays":0}', 0],
    ['{"logRetentionDays":-1}', 0],
    ['{"logRetentionDays":"7"}', 0],
    ['not json', 0],
  ])('%s -> %i', (text, expected) => {
    const file = path.join(dir, 'config.json');
    writeFileSync(file, text);
    expect(readLogRetentionDays(file)).toBe(expected);
  });

  test('a missing config file means the default', () => {
    expect(readLogRetentionDays(path.join(dir, 'absent.json'))).toBe(30);
  });
});

test.each([
  ['30', 30],
  [' 0 ', 0],
  ['', null],
  ['-1', null],
  ['1.5', null],
  ['3651', null],
])('the Settings field reads %j as %j', (text, expected) => {
  expect(parseLogRetentionInput(text)).toBe(expected);
});

test('the stream moves to a new file at a new day, ending the old one and purging', () => {
  let date = new Date(2026, 0, 1, 23, 59);
  const events = [];
  const stream = createDailyLogStream({
    dir,
    now: () => date,
    purge: () => events.push('purge'),
    open: (file) => {
      const name = path.basename(file);
      events.push(`open ${name}`);
      return {
        write: (line) => events.push(`${name} ${line}`),
        end: () => events.push(`end ${name}`),
      };
    },
  });
  stream.write('a');
  stream.write('b');
  date = new Date(2026, 0, 2, 0, 0);
  stream.write('c');
  const first = 'locopilot-debug-2026-01-01.log';
  const second = 'locopilot-debug-2026-01-02.log';
  expect(events).toEqual([
    `open ${first}`,
    'purge',
    `${first} a`,
    `${first} b`,
    `open ${second}`,
    `end ${first}`,
    'purge',
    `${second} c`,
  ]);
});
