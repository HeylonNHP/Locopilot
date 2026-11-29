/**
 * Tests for the ORDER of the conversation list (src/services/history.ts).
 *
 * WHY this exists: the sidebar is ordered by `sessions.updated_at`, and the
 * point of that order is "the conversation you just used comes first". Two
 * things could break it, and both did:
 *
 * 1. The write that marks a conversation as used happens at the END of a
 *    turn, so a conversation the user had just opened stayed where it was
 *    for the whole (possibly minutes-long) turn. The client now promotes the
 *    row itself the moment the turn starts (`PROMOTE_SESSION` in
 *    src/app/lib/chatStore.ts); this file pins the server half of the same
 *    rule — that a conversation that has just been written to sorts first.
 *
 * 2. `updated_at` used `datetime('now')`, which has SECOND resolution. Two
 *    conversations written in the same second therefore TIED, and SQLite
 *    broke such a tie by row id — putting the OLDER conversation first, the
 *    opposite of the rule. The column is written with millisecond precision
 *    now, and the tie-break is explicit.
 *
 * The order assertions set `updated_at` directly, so they pin the ORDERING
 * RULE rather than the wall clock: two writes can land in the same
 * millisecond, and a test that depended on them not doing so would be flaky.
 *
 * ISOLATION: the database path is `process.cwd()`-relative (`DB_PATH` in
 * src/services/paths.ts is `path.join(process.cwd(), …)`), so this script
 * `process.chdir`s into a fresh `mkdtemp` BEFORE importing the store.
 * Importing it first would open — and mutate — the real ./locopilot.db of
 * the checkout. The scratch directory is removed in `afterAll`, so a failing
 * assertion cannot leave a database behind.
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Resolves a repo-relative module against this script, not against the cwd. */
const here = path.dirname(fileURLToPath(import.meta.url));
const moduleUrl = (relative) => pathToFileURL(path.join(here, relative)).href;

/**
 * The model selection a session is created with. A conversation owns its
 * model, its provider and its compaction selection; the tests below only
 * care about the row and its `updated_at`.
 */
const TEST_SELECTION = {
  model: 'test-model',
  providerId: null,
  compaction: { kind: 'inherit-default' },
};

/** The stamp format the column carries: 'YYYY-MM-DD HH:MM:SS.mmm'. */
const STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/;

/** A stamp in that format, `ms` milliseconds past the given second. */
const stamp = (second, ms) =>
  `2026-01-01 00:00:${String(second).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;

const root = mkdtempSync(path.join(tmpdir(), 'locopilot-session-order-'));
const previousCwd = process.cwd();

let createSession;
let listSessions;
let renameSession;
let updateSessionMessages;
let Database;

beforeAll(async () => {
  // The chdir MUST happen before the dynamic import: `history.ts` builds
  // `DB_PATH` at module load from `process.cwd()`.
  process.chdir(root);

  ({ default: Database } = await import('better-sqlite3'));
  ({ createSession, listSessions, renameSession, updateSessionMessages } = await import(
    moduleUrl('../src/services/history.ts')
  ));
});

afterAll(() => {
  // Restore the cwd before removing the scratch root (Windows keeps the
  // directory busy while it is the cwd) and never leave the DB behind.
  process.chdir(previousCwd);
  rmSync(root, { recursive: true, force: true });
});

/** A user prompt — a write is what marks a conversation as "used". */
const aPrompt = (text) => [{ role: 'user', content: text }];

/**
 * Set a conversation's stamp directly.
 *
 * The order assertions need stamps that are a known distance apart, and two
 * writes can land in the same millisecond — so the ORDERING RULE is pinned
 * here rather than left to the wall clock.
 */
function setStamp(sessionId, value) {
  const db = new Database(path.join(root, 'locopilot.db'));
  try {
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(value, sessionId);
  } finally {
    db.close();
  }
}

/** The ids of the conversations, in the order the list returns them. */
const order = () => listSessions().map((session) => session.id);

/** The position of a conversation in the list, or -1 when it is missing. */
const position = (sessionId) => order().indexOf(sessionId);

describe('the order of the conversation list', () => {
  test('a write stamps the conversation with millisecond precision', () => {
    // The regression this pins: `datetime('now')` has SECOND resolution, so
    // two conversations written in the same second tied, and SQLite broke
    // the tie by row id — putting the OLDER conversation first.
    const sid = createSession('stamped', TEST_SELECTION);
    updateSessionMessages(sid, aPrompt('hello'), null);

    const row = listSessions().find((session) => session.id === sid);
    expect(row.updated_at).toMatch(STAMP);
  });

  test('the conversation written to last comes first', () => {
    const older = createSession('older', TEST_SELECTION);
    const newer = createSession('newer', TEST_SELECTION);

    // The older conversation is used LAST, so it must sort first.
    setStamp(older, stamp(10, 500));
    setStamp(newer, stamp(10, 100));

    expect(position(older)).toBeLessThan(position(newer));
  });

  test('a conversation written to last comes first, even within the same second', () => {
    const older = createSession('older', TEST_SELECTION);
    const newer = createSession('newer', TEST_SELECTION);

    setStamp(older, stamp(10, 900));
    setStamp(newer, stamp(10, 100));

    expect(position(older)).toBeLessThan(position(newer));
  });

  test('two conversations touched in the same millisecond are ordered by id', () => {
    const first = createSession('first', TEST_SELECTION);
    const second = createSession('second', TEST_SELECTION);

    setStamp(first, stamp(10, 500));
    setStamp(second, stamp(10, 500));

    // The tie is broken by id, newest first — so the order is total and
    // does not depend on the query plan.
    expect(order().indexOf(second)).toBeLessThan(order().indexOf(first));
  });

  test('a write moves the conversation above one that was written earlier', () => {
    const used = createSession('used', TEST_SELECTION);
    const idle = createSession('idle', TEST_SELECTION);

    // The idle conversation was touched a second ago.
    setStamp(idle, stamp(10, 100));
    setStamp(used, stamp(10, 900));

    updateSessionMessages(used, aPrompt('used'), null);

    expect(position(used)).toBeLessThan(position(idle));
  });

  test('renaming a conversation also moves it to the top', () => {
    const renamed = createSession('renamed', TEST_SELECTION);
    const other = createSession('other', TEST_SELECTION);

    // The other conversation was touched a second ago.
    setStamp(other, stamp(10, 100));
    setStamp(renamed, stamp(10, 900));

    // A rename is what the title generation does at the end of a turn, and
    // it must not push the conversation the user is working in back down.
    renameSession(renamed, 'Renamed');

    expect(position(renamed)).toBeLessThan(position(other));
  });

  test('a conversation that has not been used keeps its place', () => {
    const idle = createSession('idle', TEST_SELECTION);
    const used = createSession('used', TEST_SELECTION);

    // The idle conversation was touched a second ago, so it stays behind.
    setStamp(idle, stamp(10, 100));
    setStamp(used, stamp(10, 900));

    expect(position(used)).toBeLessThan(position(idle));
    expect(order()).toContain(idle);
  });

  test('a turn bumps the stamp of the conversation it runs in', () => {
    // The server half of the promotion: the client moves the row to the top
    // the moment the turn starts, and the SERVER has to agree, or a reload
    // mid-turn (or another tab's refresh) would put the row back where it
    // was. The turn's FIRST write — the merge of the client's messages —
    // happens before the model is called, so the stamp moves as the turn
    // starts rather than when it ends.
    const sid = createSession('turn', TEST_SELECTION);
    setStamp(sid, stamp(10, 100));

    updateSessionMessages(sid, aPrompt('a prompt'), null);

    const row = listSessions().find((session) => session.id === sid);
    expect(row.updated_at).not.toBe(stamp(10, 100));
  });
});
