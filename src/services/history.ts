/**
 * history.ts
 *
 * Manages persistent conversation history using a local SQLite database.
 * All sessions and their messages are stored in locopilot.db in the working
 * directory. This module is intentionally a thin, synchronous wrapper around
 * better-sqlite3 so callers don't need to think about SQL.
 *
 * Schema
 * ──────
 *   sessions             – one row per named conversation
 *   messages             – ordered messages belonging to a session
 *   session_recent_files – the files a session last read or wrote, keyed by
 *                          absolute path; survives `updateSessionMessages`
 */

import Database from 'better-sqlite3';

import type { ContextBreakdown } from '@/types/contextBreakdown';
import type { ContextEvent } from '@/types/contextPruning';

import { debugLog } from '@/app/lib/debugLogger';
import { DB_PATH } from '@/services/paths';
import { normalisePruneMark } from '@/services/pruneMark';
import {
  createSubagentRunStore,
  ensureSubagentRunsTable,
  type SubagentRunStore,
} from '@/services/subagentRuns/store';
import {
  coherentCompactionPair,
  selectionFromColumns,
  selectionToColumns,
  type SessionSelection,
  type SessionSelectionColumns,
} from '@/services/sessionSelection';
import { isSpecialTokenStrippingEnabled } from '@/services/specialTokenSetting';

import { type ChatMessage, type SubagentTrace } from './llm';
import { emitSessionEvent } from './sessionEvents';
import { type LegacyRow, planSubagentLogMigration } from './subagentLogMigration';
import { normaliseSubagentTrace } from './subagentSteps';
import { sanitizeChatMessage } from './textUtils';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Session extends SessionSelectionColumns {
  id: number;
  name: string;
  created_at: string;
  updated_at: string;
  last_prompt_eval_count: number | null;
  last_eval_count: number | null;
  last_total_tokens: number | null;
  /** JSON snapshot of the last turn's context breakdown (`ContextBreakdown`), or NULL. */
  last_context_breakdown: string | null;
}

/**
 * A session row as the API returns it: everything except the raw
 * `last_context_breakdown` JSON cell.
 *
 * WHY it is stripped: the cell is a snapshot the client receives PARSED (in
 * `lastTokenStats.contextBreakdown` on `GET /api/sessions/[id]`) and never
 * reads off the list, so shipping the JSON string with every row in
 * `GET /api/sessions` would only bloat every sidebar refresh.
 */
export type PublicSession = Omit<Session, 'last_context_breakdown'>;

export function toPublicSession(session: Session): PublicSession {
  const { last_context_breakdown: _storedBreakdown, ...rest } = session;
  return rest;
}

export interface SessionTokenStats {
  promptEvalCount: number;
  evalCount: number;
  /**
   * The context breakdown to persist with these stats. ABSENT leaves the stored
   * snapshot untouched (an intermediate flush of the same turn); an explicit
   * `null` clears it (a compaction invalidates the message slice); an object
   * replaces it.
   */
  contextBreakdown?: ContextBreakdown | null;
}

/**
 * One row of `session_recent_files`, as handed to the compaction planner.
 *
 * The shape is camelCase on purpose: `lastSeenAt` is a JS epoch-millisecond
 * number, and the planner renders relative ages from it directly.
 */
export interface RecentFileRow {
  /** Absolute path of the file (never a relative one — the cwd drifts). */
  path: string;
  /** The tool that touched it last: `read_file`, `patch_file`, or `write_file`. */
  tool: string;
  /** How many times the session touched this path. */
  hits: number;
  /** Epoch milliseconds of the last touch. */
  lastSeenAt: number;
}

// ---------------------------------------------------------------------------
// Database bootstrapping
// ---------------------------------------------------------------------------

const db = new Database(DB_PATH);

/**
 * The `updated_at` expression every writer of that column uses.
 *
 * WHY millisecond precision and not `datetime('now')`: the sidebar is
 * ordered by this column, and `datetime('now')` has SECOND resolution. Two
 * conversations touched in the same second therefore TIE, and SQLite breaks
 * such a tie by row id — so the OLDER conversation sorted first. A
 * conversation the user had just opened would land below one they had left
 * long ago, which is the opposite of what the sidebar is for.
 *
 * The format is fixed-width and zero-padded, so a lexicographic sort is
 * also a chronological one.
 */
const UPDATED_AT_NOW = "strftime('%Y-%m-%d %H:%M:%f','now')";

/**
 * Runs one bootstrap step and reports a failure instead of throwing.
 *
 * WHY this module must not throw here: `history.ts` is imported by every route,
 * so a throw at import is not "recent files are unavailable" — it is "the app
 * does not start". A READ-ONLY database (a backup opened in place, a copy on a
 * read-only mount) cannot set `journal_mode = WAL` and cannot `CREATE TABLE`; a
 * `session_recent_files` that some older version created with different columns
 * makes the index below fail. Every one of those must degrade the FEATURE, so
 * the failure goes to the debug log and the readers/writers fall back (see
 * `getRecentFileStatements`).
 */
function bootstrapStep(label: string, step: () => void): void {
  try {
    step();
  } catch (err) {
    try {
      debugLog.debug('history-bootstrap-degraded', {
        step: label,
        error: err instanceof Error ? err.message : String(err),
      });
    } catch {
      // The logger itself is best-effort.
    }
  }
}

// Enable WAL for better concurrent read performance and reliability. It is a
// WRITE, so a read-only database refuses it — which must not be fatal.
bootstrapStep('journal_mode', () => db.pragma('journal_mode = WAL'));
bootstrapStep('foreign_keys', () => db.pragma('foreign_keys = ON'));
// Let freed pages go back to the disk. A database made before this has
// auto_vacuum NONE (0); converting it takes ONE VACUUM (needs up to twice the
// file size in free disk, blocks writers meanwhile), after which this is a no-op.
bootstrapStep('auto_vacuum', () => {
  if (db.pragma('auto_vacuum', { simple: true }) !== 0) return;
  db.pragma('auto_vacuum = INCREMENTAL');
  db.exec('VACUUM');
});
// Keep the WAL from staying at its peak size after a checkpoint (64 MB).
bootstrapStep('journal_size_limit', () => db.pragma('journal_size_limit = 67108864'));

db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        name       TEXT    NOT NULL,
        model      TEXT    NOT NULL,
        created_at DATETIME DEFAULT (datetime('now')),
        updated_at DATETIME DEFAULT (${UPDATED_AT_NOW})
    );

    CREATE TABLE IF NOT EXISTS messages (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL,
        role       TEXT    NOT NULL,
        content    TEXT    NOT NULL DEFAULT '',
        thinking   TEXT    NOT NULL DEFAULT '',
        tool_calls TEXT    NOT NULL DEFAULT '[]',
        images     TEXT    NOT NULL DEFAULT '[]',
        created_at DATETIME,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

`);

// The recent-files table gets its OWN bootstrap step, because it is the only
// one whose failure is survivable: a database that cannot be written still
// serves the history it already holds, and the stub is a convenience. (The core
// schema above stays unguarded on purpose — without `sessions` and `messages`
// there is nothing here to serve, and the prepared statements below would throw
// at import anyway.)
bootstrapStep('recent-files-schema', () => {
  db.exec(`
    -- Files the session has read or written, one row per absolute path.
    -- WHY a separate table: a compaction replaces every row of 'messages'
    -- (see updateSessionMessages), so the paths that live only inside
    -- 'tool_calls' JSON are destroyed exactly when we need them most. This
    -- table is written by the tool-dispatch hook and read by the compaction
    -- planner to re-inject a stub of the recently touched files.
    --
    -- last_seen_at is epoch MILLISECONDS written from JS (Date.now()),
    -- not SQL datetime('now'): the stub renders relative ages ('4m ago')
    -- and must not depend on SQLite's date formatting.
    CREATE TABLE IF NOT EXISTS session_recent_files (
        session_id   INTEGER NOT NULL,
        path         TEXT    NOT NULL,
        tool         TEXT    NOT NULL DEFAULT '',
        hits         INTEGER NOT NULL DEFAULT 1,
        last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, path),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_session_recent_files_recent
        ON session_recent_files (session_id, last_seen_at DESC);
  `);
});

// Saved sub-agent runs (resume). Non-fatal like the recent-files table: a
// database that cannot create it only loses the feature.
bootstrapStep('subagent_runs', () => ensureSubagentRunsTable(db));

function addColumnIfMissing(sql: string): void {
  try {
    db.exec(sql);
  } catch {
    // Column likely already exists.
  }
}

addColumnIfMissing('ALTER TABLE sessions ADD COLUMN last_prompt_eval_count INTEGER');
addColumnIfMissing('ALTER TABLE sessions ADD COLUMN last_eval_count INTEGER');
addColumnIfMissing('ALTER TABLE sessions ADD COLUMN last_total_tokens INTEGER');
// The last turn's context-window breakdown, as JSON (`ContextBreakdown`).
// Nullable: a session that has never completed a turn (or one created before
// this feature) has no snapshot, and the popover shows its degraded state for
// it rather than a stale one.
addColumnIfMissing('ALTER TABLE sessions ADD COLUMN last_context_breakdown TEXT');
// A conversation's own model selection. `sessions.model` already existed and
// is the conversation's main model; these three pin the rest of it. They are
// nullable on purpose: NULL means "not pinned", so a row written before this
// feature keeps working without a backfill.
addColumnIfMissing('ALTER TABLE sessions ADD COLUMN provider_id TEXT');
addColumnIfMissing('ALTER TABLE sessions ADD COLUMN compaction_model TEXT');
addColumnIfMissing('ALTER TABLE sessions ADD COLUMN compaction_provider_id TEXT');
// The reasoning levels of the two models. Nullable on purpose: NULL means
// "inherit the global default", so a conversation created before this feature
// keeps following the default until the user picks a level. Creation pins the
// resolved values (`resolveCreationSelection`), so new rows are never NULL.
addColumnIfMissing('ALTER TABLE sessions ADD COLUMN reasoning_effort TEXT');
addColumnIfMissing('ALTER TABLE sessions ADD COLUMN compaction_reasoning_effort TEXT');

// A backfill for the `updated_at` format.
//
// Rows written before the millisecond-precision format existed hold
// 'YYYY-MM-DD HH:MM:SS'. A legacy value and a new value of the SAME
// second compare oddly as text: the legacy one is a PREFIX of the new one,
// so it sorts BEFORE it — meaning a conversation touched in that second
// would land below one touched a moment later, the opposite of the
// intent. Rewriting the old rows to the same shape ('...:SS.000') makes
// every value comparable, and the migration is idempotent: a value that
// already carries a fraction is left alone.
//
// The length test picks out the legacy shape, and the parse test keeps a
// value `strftime` cannot read (which would become NULL) untouched.
bootstrapStep('updated-at-precision', () => {
  db.exec(
    `UPDATE sessions
        SET updated_at = strftime('%Y-%m-%d %H:%M:%f', updated_at)
      WHERE updated_at IS NOT NULL
        AND length(updated_at) = 19
        AND strftime('%Y-%m-%d %H:%M:%f', updated_at) IS NOT NULL`
  );
});

// A bootstrap migration for the compaction PAIR.
//
// The pair used to be two independent nullable columns, which admitted a
// compaction MODEL with no provider — the state that sent a compaction model
// to an endpoint that did not have it. The selection is one value with three
// states now (`CompactionSelection` in `src/services/sessionSelection.ts`),
// and the only combination the columns cannot express is that half-pair.
//
// The repair is deliberately the SAFE direction: the row falls back to
// "inherit the global default", which always names a model AND a provider
// that belong together. A row whose model is `''` ("same as the main model")
// keeps that meaning and only loses the provider it cannot have.
//
// It is a no-op on the owner's databases (478 sessions, no half-pairs; 117 in
// the dev database, no half-pairs), but it makes the guarantee hold on ANY
// database.
try {
  db.exec(
    `UPDATE sessions SET compaction_provider_id = NULL
       WHERE compaction_model = ''
         AND compaction_provider_id IS NOT NULL
         AND TRIM(compaction_provider_id) <> ''`
  );
  db.exec(
    `UPDATE sessions SET compaction_model = NULL, compaction_provider_id = NULL
       WHERE compaction_model IS NOT NULL
         AND TRIM(compaction_model) <> ''
         AND (compaction_provider_id IS NULL OR TRIM(compaction_provider_id) = '')`
  );
} catch {
  // A database that cannot be migrated still works: the read path
  // (`selectionFromColumns`) normalises the same rows on the way out.
}
addColumnIfMissing("ALTER TABLE messages ADD COLUMN thinking TEXT NOT NULL DEFAULT ''");
addColumnIfMissing("ALTER TABLE messages ADD COLUMN images TEXT NOT NULL DEFAULT '[]'");
addColumnIfMissing("ALTER TABLE messages ADD COLUMN subagent_id TEXT NOT NULL DEFAULT ''");
addColumnIfMissing("ALTER TABLE messages ADD COLUMN tool_call_id TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('ALTER TABLE messages ADD COLUMN created_at DATETIME');
addColumnIfMissing("ALTER TABLE messages_staging ADD COLUMN tool_call_id TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('ALTER TABLE messages_staging ADD COLUMN created_at DATETIME');
// What the sub-agents of a `run_subagents` call printed, as JSON
// (`SubagentTrace[]`), on the `tool` row that answers that call. It must exist
// on BOTH tables: full rewrites go through `messages_staging`, so a column
// missing there would silently drop every trace on the next write.
addColumnIfMissing("ALTER TABLE messages ADD COLUMN subagent_traces TEXT NOT NULL DEFAULT '[]'");
addColumnIfMissing(
  "ALTER TABLE messages_staging ADD COLUMN subagent_traces TEXT NOT NULL DEFAULT '[]'"
);
// What requests leave out of a message (`ChatMessage.pruned`, JSON), or NULL.
// On BOTH tables, for the same reason as the traces.
addColumnIfMissing('ALTER TABLE messages ADD COLUMN pruned TEXT');
addColumnIfMissing('ALTER TABLE messages_staging ADD COLUMN pruned TEXT');

// Effectiveness log of context pruning: numbers and names, never message text.
// NO foreign key: the rows must outlive a deleted session.
bootstrapStep('context-events-schema', () => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS context_events (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at    DATETIME NOT NULL DEFAULT (${UPDATED_AT_NOW}),
        session_id    INTEGER,
        request_id    TEXT,
        agent_id      TEXT,
        event         TEXT    NOT NULL,
        source        TEXT,
        model         TEXT,
        provider      TEXT,
        window_tokens INTEGER,
        tokens_before INTEGER,
        tokens_after  INTEGER,
        item_count    INTEGER,
        detail        TEXT
    );
  `);
});

// Legacy `subagent_log` rows become traces on the tool row of their call. Runs
// once per database (it deletes the rows it moves, so a second run finds none),
// in ONE transaction, and as its own bootstrap step: a database that cannot be
// written still serves its history, and an old session is only missing its
// traces' new home, never its messages.
bootstrapStep('subagent-traces-migration', () => {
  const sessionIds = (
    db.prepare("SELECT DISTINCT session_id FROM messages WHERE role = 'subagent_log'").all() as {
      session_id: number;
    }[]
  ).map((row) => row.session_id);
  if (sessionIds.length === 0) return;

  const selectRows = db.prepare<[number]>(
    'SELECT id, role, content, subagent_id, tool_calls, tool_call_id FROM messages WHERE session_id = ? ORDER BY id ASC'
  );
  const setTraces = db.prepare<[string, number]>(
    'UPDATE messages SET subagent_traces = ? WHERE id = ?'
  );
  const deleteRow = db.prepare<[number]>('DELETE FROM messages WHERE id = ?');

  let attached = 0;
  let dropped = 0;
  db.transaction(() => {
    for (const sessionId of sessionIds) {
      const rows = (
        selectRows.all(sessionId) as {
          id: number;
          role: string;
          content: string;
          subagent_id: string;
          tool_calls: string;
          tool_call_id: string;
        }[]
      ).map(
        (row): LegacyRow => ({
          id: row.id,
          role: row.role,
          content: row.content,
          subagentId: row.subagent_id,
          toolCalls: row.tool_calls,
          toolCallId: row.tool_call_id,
        })
      );
      const plan = planSubagentLogMigration(rows);
      for (const [rowId, traces] of plan.traces) {
        setTraces.run(JSON.stringify(traces), rowId);
      }
      for (const rowId of plan.deleteIds) {
        deleteRow.run(rowId);
      }
      attached += plan.attached;
      dropped += plan.dropped;
    }
  })();
  debugLog.debug('subagent-traces-migration', {
    sessions: sessionIds.length,
    attached,
    dropped,
  });
});

// ---------------------------------------------------------------------------
// Prepared statements (created once, reused on every call)
// ---------------------------------------------------------------------------

const stmtInsertSession = db.prepare<
  [string, string, string | null, string | null, string | null, string | null, string | null]
>(
  `INSERT INTO sessions (name, model, provider_id, compaction_model, compaction_provider_id, reasoning_effort, compaction_reasoning_effort, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ${UPDATED_AT_NOW})`
);

/**
 * A conversation's model selection.
 *
 * Unlike the other `UPDATE sessions` statements this one does NOT bump
 * `updated_at`: a model change is a setting change, not conversation
 * activity, and bumping it would jump the conversation to the top of the
 * sidebar for something the user did not do in the conversation.
 */
const stmtUpdateSessionSelection = db.prepare<
  [string, string | null, string | null, string | null, string | null, string | null, number]
>(
  'UPDATE sessions SET model = ?, provider_id = ?, compaction_model = ?, compaction_provider_id = ?, reasoning_effort = ?, compaction_reasoning_effort = ? WHERE id = ?'
);

const stmtGetSessionSelection = db.prepare<[number]>(
  'SELECT model, provider_id, compaction_model, compaction_provider_id, reasoning_effort, compaction_reasoning_effort FROM sessions WHERE id = ?'
);

const stmtUpdateSessionName = db.prepare<[string, number]>(
  `UPDATE sessions SET name = ?, updated_at = ${UPDATED_AT_NOW} WHERE id = ?`
);

const stmtUpdateSessionTimestamp = db.prepare<[number]>(
  `UPDATE sessions SET updated_at = ${UPDATED_AT_NOW} WHERE id = ?`
);

const stmtUpdateSessionTokenStats = db.prepare<[number, number, number, number]>(
  `UPDATE sessions SET last_prompt_eval_count = ?, last_eval_count = ?, last_total_tokens = ?, updated_at = ${UPDATED_AT_NOW} WHERE id = ?`
);

/** Same update, also replacing the stored context breakdown (NULL clears it). */
const stmtUpdateSessionTokenStatsWithBreakdown = db.prepare<
  [number, number, number, string | null, number]
>(
  `UPDATE sessions SET last_prompt_eval_count = ?, last_eval_count = ?, last_total_tokens = ?, last_context_breakdown = ?, updated_at = ${UPDATED_AT_NOW} WHERE id = ?`
);

const stmtClearStoredContextBreakdown = db.prepare<[number]>(
  'UPDATE sessions SET last_context_breakdown = NULL WHERE id = ?'
);

const stmtClearSessionTokenStats = db.prepare<[number]>(
  `UPDATE sessions SET last_prompt_eval_count = NULL, last_eval_count = NULL, last_total_tokens = NULL, last_context_breakdown = NULL, updated_at = ${UPDATED_AT_NOW} WHERE id = ?`
);

/**
 * The conversations, most recently used first.
 *
 * The tie-break on `id` makes the order total: two conversations touched
 * within the same millisecond would otherwise be ordered by whatever the
 * query plan happens to produce, and the OLDER one could come first — the
 * opposite of what the list is for. `id DESC` puts the more recently created
 * conversation first among such a pair.
 */
const stmtListSessions = db.prepare<[]>('SELECT * FROM sessions ORDER BY updated_at DESC, id DESC');

const stmtDeleteSession = db.prepare<[number]>('DELETE FROM sessions WHERE id = ?');

const stmtDeleteMessages = db.prepare<[number]>('DELETE FROM messages WHERE session_id = ?');

const stmtDeleteMessageRange = db.prepare<[number, number, number | null, number | null]>(
  'DELETE FROM messages WHERE session_id = ? AND id >= ? AND (? IS NULL OR id < ?)'
);

const stmtLoadMessages = db.prepare<[number]>(
  'SELECT id, role, content, thinking, tool_calls, images, subagent_id, subagent_traces, tool_call_id, created_at, pruned FROM messages WHERE session_id = ? ORDER BY id ASC'
);

// Token counting only needs the fields the counter reads (`countMessageTokensWithEncoder`
// in `src/services/tokenizer.ts`). The full load parses every tool row's
// sub-agent traces JSON (full tool outputs, by design) and sanitises every
// message; `GET /api/context-breakdown` opens on a click and must not pay
// that on every popover open.
const stmtLoadMessagesForCounting = db.prepare<[number]>(
  'SELECT role, content, thinking, tool_calls, images, tool_call_id, pruned FROM messages WHERE session_id = ? ORDER BY id ASC'
);

/** The columns written for a message, in the order of `MessageRow`. */
const MESSAGE_COLUMNS =
  'session_id, role, content, thinking, tool_calls, images, subagent_id, subagent_traces, tool_call_id, created_at, pruned';
const MESSAGE_PLACEHOLDERS = '?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?';

// Prepared here, after the column migrations above: it names added columns.
const stmtInsertMessage = db.prepare<MessageRow>(
  `INSERT INTO messages (${MESSAGE_COLUMNS}) VALUES (${MESSAGE_PLACEHOLDERS})`
);

// Session search only considers user prompts and assistant replies. Tool
// results, subagent logs, and other non-conversational roles are excluded
// so long tool outputs (fetched pages, command stdout, image base64, etc.)
// don't dominate the result list. The role filter lives on the JOIN (not
// in WHERE) so a session with no user/assistant messages can still match
// by its title.
const stmtSearchSessions = db.prepare<[string, string]>(
  `SELECT DISTINCT s.* FROM sessions s\n     LEFT JOIN messages m ON m.session_id = s.id AND m.role IN ('user', 'assistant')\n     WHERE LOWER(s.name) LIKE ? ESCAPE '\\' OR LOWER(m.content) LIKE ? ESCAPE '\\'\n     ORDER BY s.updated_at DESC, s.id DESC`
);

const stmtGetSessionName = db.prepare<[number]>('SELECT name FROM sessions WHERE id = ?');

const stmtSessionExists = db.prepare<[number]>('SELECT 1 FROM sessions WHERE id = ?');

// --- Recent files -----------------------------------------------------------
//
// Prepared on FIRST USE, not at import, and never fatally: on a database that
// is read-only, or that carries an older `session_recent_files` with a
// different shape, these three statements cannot compile at all. Doing the
// `db.prepare` here meant a throw during module evaluation — i.e. every route
// down because a convenience table was missing. The getter below turns that
// into `null`, which `recordTouchedFile` reads as "do nothing" and
// `loadRecentFiles` as "no rows".
//
// Upsert keyed on (session_id, path): a re-touch bumps the counter and the
// timestamp and refreshes which tool was last responsible for the file.
function prepareRecentFileStatements() {
  return {
    load: db.prepare<[number, number]>(
      'SELECT path, tool, hits, last_seen_at FROM session_recent_files WHERE session_id = ? ORDER BY last_seen_at DESC, path ASC LIMIT ?'
    ),
    // Keeps only the N most recent rows of one session. The secondary `path`
    // term makes the cut deterministic when several touches share a millisecond.
    prune: db.prepare<[number, number, number]>(
      `DELETE FROM session_recent_files
       WHERE session_id = ?
         AND path NOT IN (
           SELECT path FROM session_recent_files
           WHERE session_id = ?
           ORDER BY last_seen_at DESC, path ASC
           LIMIT ?
         )`
    ),
    upsert: db.prepare<[number, string, string, number]>(
      `INSERT INTO session_recent_files (session_id, path, tool, hits, last_seen_at)
       VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(session_id, path) DO UPDATE SET
         tool = excluded.tool,
         hits = hits + 1,
         last_seen_at = excluded.last_seen_at`
    ),
  };
}

/** The recent-files statements, or `null` when this database cannot run them. */
let recentFileStatements: ReturnType<typeof prepareRecentFileStatements> | null | undefined;

/**
 * Returns the recent-files statements, preparing them once; `null` if the table
 * is missing, differently shaped, or in a database that refuses to be written.
 */
function getRecentFileStatements(): ReturnType<typeof prepareRecentFileStatements> | null {
  if (recentFileStatements !== undefined) return recentFileStatements;
  try {
    recentFileStatements = prepareRecentFileStatements();
  } catch (err) {
    recentFileStatements = null;
    try {
      debugLog.debug('recent-files-statements-unavailable', {
        error: err instanceof Error ? err.message : String(err),
      });
    } catch {
      // The logger itself is best-effort.
    }
  }
  return recentFileStatements;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

let subagentRunStore: SubagentRunStore | null | undefined;

/**
 * The saved-sub-agent-run store, built on first use; `null` when this database
 * cannot hold it (read-only, or the table is missing). Old finished runs are
 * pruned once, when the store is first built.
 */
export function getSubagentRunStore(): SubagentRunStore | null {
  if (subagentRunStore !== undefined) return subagentRunStore;
  try {
    subagentRunStore = createSubagentRunStore(db);
    subagentRunStore.prune();
  } catch (err) {
    subagentRunStore = null;
    try {
      debugLog.debug('subagent-run-store-unavailable', {
        error: err instanceof Error ? err.message : String(err),
      });
    } catch {
      // The logger itself is best-effort.
    }
  }
  return subagentRunStore;
}

/**
 * Returns true if a session with the given id exists.
 */
export function sessionExists(sessionId: number): boolean {
  const row = stmtSessionExists.get(sessionId) as { 1: number } | undefined;
  return row !== undefined;
}

/**
 * Creates a new session and returns its id.
 *
 * @param name      – Human-readable title (will be updated from first user message).
 * @param selection – The model selection the conversation runs on.
 */
export function createSession(name: string, selection: SessionSelection): number {
  const columns = selectionToColumns(selection);
  const result = stmtInsertSession.run(
    name,
    columns.model,
    columns.provider_id,
    columns.compaction_model,
    columns.compaction_provider_id,
    columns.reasoning_effort,
    columns.compaction_reasoning_effort
  );
  return result.lastInsertRowid as number;
}

/**
 * Records a conversation's model selection and announces it to open tabs.
 *
 * Like `renameSession`, this is the one place that writes the change and the
 * one place that announces it, so every path that changes a conversation's
 * model is covered without any of them having to remember to push it.
 */
export function updateSessionSelection(sessionId: number, selection: SessionSelection): void {
  const columns = selectionToColumns(selection);
  stmtUpdateSessionSelection.run(
    columns.model,
    columns.provider_id,
    columns.compaction_model,
    columns.compaction_provider_id,
    columns.reasoning_effort,
    columns.compaction_reasoning_effort,
    sessionId
  );
  emitSessionEvent({
    kind: 'model-changed',
    sessionId,
    model: selection.model,
    providerId: selection.providerId,
    // The compaction selection is ONE value — the NORMALISED one, the pair
    // that was actually written: the row can never hold a compaction model
    // without the provider that serves it, so neither may the frame that
    // announces the change. It is read back out of the columns that were
    // written, so the frame and the row cannot disagree.
    compaction: selectionFromColumns(columns).compaction,
    reasoningEffort: columns.reasoning_effort,
    compactionReasoningEffort: columns.compaction_reasoning_effort,
  });
}

/**
 * A conversation's stored selection, or `undefined` when it does not exist.
 *
 * The `PATCH` route reads this inside the per-session queue to merge a
 * field-preserving patch onto the row that is current at write time, not onto
 * the copy the request happened to carry.
 */
export function getSessionSelection(sessionId: number): SessionSelection | undefined {
  const row = stmtGetSessionSelection.get(sessionId) as SessionSelectionColumns | undefined;
  return row === undefined ? undefined : selectionFromColumns(row);
}

/**
 * Renames an existing session (e.g. to the first user prompt).
 *
 * Every rename path funnels through here — the synchronous fallback title, the
 * background LLM-generated title, and `/title` — so this is the one place that
 * announces the change to open browser tabs. Without that push the client can
 * only learn a title by re-reading `GET /api/sessions`, and the interesting
 * renames happen after the response stream has already closed, which is how
 * stale titles ended up needing an F5.
 */
export function renameSession(sessionId: number, name: string): void {
  stmtUpdateSessionName.run(name, sessionId);
  emitSessionEvent({ kind: 'renamed', sessionId, name });
}

/**
 * Returns the name of a session, or undefined if the session does not exist.
 */
export function getSessionName(sessionId: number): string | undefined {
  const row = stmtGetSessionName.get(sessionId) as { name: string } | undefined;
  return row?.name;
}

/**
 * A session row with its compaction pair NORMALISED.
 *
 * The row can only hold a coherent pair (the write path normalises it and
 * the bootstrap migration repairs what an older build left behind), but the
 * pair is normalised on the way OUT as well: this row is what the browser
 * reads, and a browser that received a compaction model without the
 * provider that serves it would send that half-pair back in its next chat
 * request, where the server refuses it — a conversation that cannot be
 * resumed because of a row the server itself wrote.
 */
function normaliseSessionRow(row: Session): Session {
  const pair = coherentCompactionPair(row.compaction_model, row.compaction_provider_id);
  if (pair.model === row.compaction_model && pair.providerId === row.compaction_provider_id) {
    return row;
  }
  return {
    ...row,
    compaction_model: pair.model,
    compaction_provider_id: pair.providerId,
  };
}

/**
 * Returns all sessions ordered by most-recently-updated first.
 */
export function listSessions(): Session[] {
  return (stmtListSessions.all() as Session[]).map(normaliseSessionRow);
}

/**
 * Searches sessions by title and the content of user/assistant messages.
 * Tool results, subagent logs, and other non-conversational roles are
 * intentionally excluded from the message-content half of the match.
 */
export function searchSessions(query: string): Session[] {
  // Escape the SQL LIKE wildcards (`%`, `_`) AND the escape character itself
  // so a query containing a literal `%` or `_` matches literally. The old code
  // produced `\%`/`\_` but the statement had no `ESCAPE '\'` clause, so SQLite
  // treated the backslash as a literal character and the `%`/`_` as wildcards
  // — sessions whose title/content contained `%` or `_` were unfindable.
  const escaped = query
    .toLowerCase()
    .replaceAll('\\', String.raw`\\`)
    .replaceAll('%', String.raw`\%`)
    .replaceAll('_', String.raw`\_`);
  const q = `%${escaped}%`;
  return (stmtSearchSessions.all(q, q) as Session[]).map(normaliseSessionRow);
}

/**
 * Deletes a session and all its messages.
 */
export function deleteSession(sessionId: number): void {
  stmtDeleteSession.run(sessionId);
  releaseFreedSpace();
}

/** Returns freed pages to the disk. Best-effort: a busy reader may block the checkpoint. */
function releaseFreedSpace(): void {
  try {
    db.pragma('incremental_vacuum');
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    // The delete itself succeeded; space is reclaimed on a later delete.
  }
}

/**
 * Clears ONLY the stored context-breakdown snapshot (its Messages slice went
 * stale because the stored messages changed). The token counts and the
 * `updated_at` ordering are left alone.
 */
export function clearStoredContextBreakdown(sessionId: number): void {
  stmtClearStoredContextBreakdown.run(sessionId);
}

/**
 * What is stored: never a system message (the prompt is injected on the fly),
 * and never a display-only tool message (no `tool_call_id`; the client makes
 * them from the 'tool_call' and 'tool_progress' events).
 */
function isPersistableMessage(message: ChatMessage): boolean {
  if (message.role === 'system') return false;
  return message.role !== 'tool' || !!message.tool_call_id;
}

/** The values of one `messages` row, in the order of {@link MESSAGE_COLUMNS}. */
type MessageRow = [
  sessionId: number,
  role: string,
  content: string,
  thinking: string,
  toolCalls: string,
  images: string,
  subagentId: string,
  subagentTraces: string,
  toolCallId: string,
  createdAt: string | null,
  pruned: string | null,
];

/** Sanitises a message and maps it to its row. */
function toMessageRow(sessionId: number, message: ChatMessage, stripTokens: boolean): MessageRow {
  const sanitized = sanitizeChatMessage(message, { stripTokens });
  const isTool = sanitized.role === 'tool';
  return [
    sessionId,
    sanitized.role,
    sanitized.content ?? '',
    sanitized.thinking ?? '',
    JSON.stringify(sanitized.tool_calls ?? []),
    JSON.stringify(sanitized.images ?? []),
    '',
    // Only a `tool` row carries traces: they belong to the call it answers.
    isTool ? JSON.stringify(sanitized.subagentTraces ?? []) : '[]',
    isTool ? (sanitized.tool_call_id ?? '') : '',
    // Only user-role messages carry a createdAt; other rows store NULL so
    // they don't display a misleading timestamp in the UI.
    sanitized.role === 'user' && typeof sanitized.createdAt === 'string'
      ? sanitized.createdAt
      : null,
    // The sanitiser has already validated it and dropped an empty one.
    sanitized.pruned ? JSON.stringify(sanitized.pruned) : null,
  ];
}

/**
 * Builds and writes one row per message with `insert`, and logs what was
 * written. Call inside a transaction.
 */
function insertMessageRows(
  insert: (row: MessageRow) => void,
  sessionId: number,
  messages: readonly ChatMessage[],
  mode: 'append' | 'replace'
): void {
  const stripTokens = isSpecialTokenStrippingEnabled();
  let persisted = 0;
  let toolCount = 0;
  let toolWithCallIdCount = 0;
  for (const message of messages) {
    if (!isPersistableMessage(message)) continue;
    const row = toMessageRow(sessionId, message, stripTokens);
    const role = row[1];
    const content = row[2];
    const toolCallId = row[8];
    const isToolMessage = role === 'tool';
    debugLog.toolMessage({
      layer: 'history',
      action: 'persist',
      messageIndex: persisted,
      role,
      hasToolCallId: toolCallId !== '',
      tool_call_id: toolCallId || null,
      contentPreview: content,
      sessionId,
      isToolMessage,
      ...(isToolMessage
        ? {
            toolCallIdWritten: toolCallId !== '',
            note:
              toolCallId === ''
                ? 'EMPTY tool_call_id being written for tool message'
                : 'tool_call_id present',
          }
        : {}),
    });
    insert(row);
    persisted++;
    if (isToolMessage) {
      toolCount++;
      if (toolCallId !== '') toolWithCallIdCount++;
    }
  }

  debugLog.debug('persist-summary', {
    sessionId,
    mode,
    totalPersisted: persisted,
    toolMessageCount: toolCount,
    toolMessagesWithToolCallId: toolWithCallIdCount,
    toolMessagesWithEmptyToolCallId: toolCount - toolWithCallIdCount,
  });
}

/** Stores the turn's token stats; every branch moves `updated_at`. */
function writeSessionStats(sessionId: number, tokenStats?: SessionTokenStats | null): void {
  if (!tokenStats) {
    stmtUpdateSessionTimestamp.run(sessionId);
    return;
  }
  const totalTokens = tokenStats.promptEvalCount + tokenStats.evalCount;
  if (tokenStats.contextBreakdown === undefined) {
    // An intermediate flush of the turn: keep whichever breakdown was
    // stored before (the turn's final flush replaces it).
    stmtUpdateSessionTokenStats.run(
      tokenStats.promptEvalCount,
      tokenStats.evalCount,
      totalTokens,
      sessionId
    );
  } else {
    stmtUpdateSessionTokenStatsWithBreakdown.run(
      tokenStats.promptEvalCount,
      tokenStats.evalCount,
      totalTokens,
      tokenStats.contextBreakdown === null ? null : JSON.stringify(tokenStats.contextBreakdown),
      sessionId
    );
  }
}

/**
 * Adds messages after every stored row, without reading or rewriting them, so
 * saved rows keep their ids. New ids are larger (AUTOINCREMENT), so they sort
 * last.
 *
 * One transaction, and nothing runs after it: a failed call stored nothing,
 * which is what makes retrying it safe (a repeated append would duplicate).
 */
export function appendSessionMessages(
  sessionId: number,
  messages: readonly ChatMessage[],
  tokenStats?: SessionTokenStats | null
): void {
  db.transaction(() => {
    insertMessageRows((row) => stmtInsertMessage.run(...row), sessionId, messages, 'append');
    writeSessionStats(sessionId, tokenStats);
  })();
}

/**
 * Replaces all stored messages for a session with the provided array; every row
 * gets a new id. For when the stored rows must change (turn-start merge,
 * compaction, clear-images, prune marks). To only add, use
 * {@link appendSessionMessages}.
 */
export function updateSessionMessages(
  sessionId: number,
  messages: ChatMessage[],
  tokenStats?: SessionTokenStats | null
): void {
  const run = db.transaction(() => {
    // Insert new messages into a temp staging table first, so the
    // original data survives if the process crashes mid-write.
    db.exec(
      'CREATE TABLE IF NOT EXISTS messages_staging ' +
        '(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, ' +
        "role TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', " +
        "thinking TEXT NOT NULL DEFAULT '', tool_calls TEXT NOT NULL DEFAULT '[]', " +
        "images TEXT NOT NULL DEFAULT '[]', subagent_id TEXT NOT NULL DEFAULT '', " +
        "subagent_traces TEXT NOT NULL DEFAULT '[]', " +
        "tool_call_id TEXT NOT NULL DEFAULT '', created_at DATETIME, pruned TEXT)"
    );
    const stmtDeleteStaging = db.prepare<[number]>(
      'DELETE FROM messages_staging WHERE session_id = ?'
    );
    stmtDeleteStaging.run(sessionId);

    const stmtInsertStaging = db.prepare<MessageRow>(
      `INSERT INTO messages_staging (${MESSAGE_COLUMNS}) VALUES (${MESSAGE_PLACEHOLDERS})`
    );
    insertMessageRows((row) => stmtInsertStaging.run(...row), sessionId, messages, 'replace');

    // Atomic swap: delete originals only after staging is complete,
    // then move staged rows into the real table.
    stmtDeleteMessages.run(sessionId);
    const stmtCopyStaging = db.prepare<[number]>(
      `INSERT INTO messages (${MESSAGE_COLUMNS}) ` +
        `SELECT ${MESSAGE_COLUMNS} FROM messages_staging WHERE session_id = ?`
    );
    stmtCopyStaging.run(sessionId);
    stmtDeleteStaging.run(sessionId);
    writeSessionStats(sessionId, tokenStats);
  });
  run();
}

/**
 * Parses a `subagent_traces` cell; anything malformed reads as "no traces".
 * A trace is kept when it has steps (Phase 1 and later) or the legacy flat
 * `content`; a step of an unknown kind is dropped, not the trace.
 */
function parseSubagentTraces(raw: string | null | undefined): SubagentTrace[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const traces: SubagentTrace[] = [];
    for (const item of parsed) {
      const trace = normaliseSubagentTrace(item);
      if (trace) traces.push(trace);
    }
    return traces;
  } catch {
    return [];
  }
}

/** Parses a `pruned` cell; anything malformed reads as "no mark". */
function parsePruneMark(raw: string | null | undefined): ChatMessage['pruned'] {
  if (!raw) return undefined;
  try {
    return normalisePruneMark(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/**
 * Loads and returns the full message history for a session.
 */
export function loadSessionMessages(sessionId: number): ChatMessage[] {
  const rows = stmtLoadMessages.all(sessionId) as {
    id: number;
    role: string;
    content: string;
    thinking: string;
    tool_calls: string;
    images: string;
    subagent_id: string;
    subagent_traces: string;
    tool_call_id: string;
    created_at: string | null;
    pruned: string | null;
  }[];

  let loadToolCount = 0;
  let loadToolEmptyCallIdCount = 0;
  const stripTokens = isSpecialTokenStrippingEnabled();

  const loaded = rows.map((row, index) => {
    const rowId = row.id as number;
    const role = row.role;
    const dbToolCallId = row.tool_call_id;
    const isToolMessage = role === 'tool';
    const hasToolCallId = isToolMessage && dbToolCallId !== '';

    debugLog.toolMessage({
      layer: 'history',
      action: 'load',
      messageIndex: index,
      rowId,
      role,
      hasToolCallId,
      tool_call_id: dbToolCallId || null,
      contentPreview: row.content,
      sessionId,
      isToolMessage,
      ...(isToolMessage
        ? {
            dbToolCallIdValue: dbToolCallId,
            note:
              dbToolCallId === ''
                ? 'tool message loaded with EMPTY/missing tool_call_id'
                : 'tool message loaded with tool_call_id present',
          }
        : {}),
    });
    if (isToolMessage) {
      loadToolCount++;
      if (dbToolCallId === '') loadToolEmptyCallIdCount++;
    }

    let toolCalls: ChatMessage['tool_calls'] | undefined;
    try {
      const parsed = JSON.parse(row.tool_calls);
      if (Array.isArray(parsed) && parsed.length > 0) {
        toolCalls = parsed as ChatMessage['tool_calls'];
      }
    } catch {
      toolCalls = undefined;
    }
    let images: string[] = [];
    try {
      images = JSON.parse(row.images ?? '[]');
    } catch {
      images = [];
    }
    const msg: ChatMessage = {
      role: row.role as ChatMessage['role'],
      content: row.content,
      id: rowId,
    };
    if (row.thinking) {
      msg.thinking = row.thinking;
    }
    if (toolCalls && toolCalls.length > 0) {
      msg.tool_calls = toolCalls;
    }
    if (images && images.length > 0) {
      msg.images = images;
    }
    if (row.role === 'tool') {
      const traces = parseSubagentTraces(row.subagent_traces);
      if (traces.length > 0) {
        msg.subagentTraces = traces;
      }
    }
    if (row.created_at && row.role === 'user') {
      msg.createdAt = row.created_at;
    }
    const pruned = parsePruneMark(row.pruned);
    if (pruned) {
      msg.pruned = pruned;
    }
    if (msg.role === 'tool') {
      // role: 'tool' requires tool_call_id, even when it is an empty string
      msg.tool_call_id = row.tool_call_id;
    } else if (row.tool_call_id) {
      msg.tool_call_id = row.tool_call_id;
    }
    return sanitizeChatMessage(msg, { stripTokens });
  });

  // Drop display-only tool messages that were incorrectly persisted by
  // earlier versions. Real tool results always carry a non-empty
  // tool_call_id; empty/missing ids are client-side UI artifacts created by
  // the 'tool_call' / 'tool_progress' / 'tool_result' SSE handlers.
  const cleaned = loaded.filter((m) => {
    if (m.role !== 'tool') return true;
    return m.tool_call_id !== null && m.tool_call_id !== undefined && m.tool_call_id !== '';
  });
  const droppedCount = loaded.length - cleaned.length;

  debugLog.debug('load-summary', {
    sessionId,
    totalLoaded: loaded.length,
    totalReturned: cleaned.length,
    droppedDisplayOnlyToolCount: droppedCount,
    toolMessageCount: loadToolCount,
    toolMessagesWithEmptyToolCallId: loadToolEmptyCallIdCount,
    toolMessagesWithToolCallId: loadToolCount - loadToolEmptyCallIdCount,
  });

  return cleaned;
}

/**
 * The minimal message list for TOKEN COUNTING: role, content, thinking,
 * tool-call arguments, images and the prune mark — the fields `countMessagesTokens` reads
 * (`src/services/tokenizer.ts`). Display-only tool rows (an empty
 * `tool_call_id` left by older versions) are dropped exactly as
 * `loadSessionMessages` drops them, so the count matches the list a turn
 * would send.
 *
 * WHY it exists: the full load parses `subagent_traces` JSON for every tool
 * row (whole tool outputs) and sanitises every message. A transcript needs
 * that; the context-usage popover, which measures on every open, does not —
 * traces and `tool_call_id` are never counted.
 */
export function loadSessionMessagesForCounting(sessionId: number): ChatMessage[] {
  const rows = stmtLoadMessagesForCounting.all(sessionId) as {
    role: string;
    content: string;
    thinking: string;
    tool_calls: string;
    images: string;
    tool_call_id: string;
    pruned: string | null;
  }[];

  const messages: ChatMessage[] = [];
  for (const row of rows) {
    if (row.role === 'tool' && (!row.tool_call_id || row.tool_call_id === '')) {
      continue;
    }
    let toolCalls: ChatMessage['tool_calls'] | undefined;
    try {
      const parsed: unknown = JSON.parse(row.tool_calls);
      if (Array.isArray(parsed) && parsed.length > 0) {
        toolCalls = parsed as ChatMessage['tool_calls'];
      }
    } catch {
      toolCalls = undefined;
    }
    let images: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.images ?? '[]');
      if (Array.isArray(parsed)) images = parsed as string[];
    } catch {
      images = [];
    }

    const message: ChatMessage = {
      role: row.role as ChatMessage['role'],
      content: row.content ?? '',
    };
    if (row.thinking) {
      message.thinking = row.thinking;
    }
    if (toolCalls) {
      message.tool_calls = toolCalls;
    }
    if (images.length > 0) {
      message.images = images;
    }
    const pruned = parsePruneMark(row.pruned);
    if (pruned) {
      message.pruned = pruned;
    }
    messages.push(message);
  }

  return messages;
}

/**
 * Deletes a user prompt and every message derived from it up to (but not
 * including) the next user prompt. If there is no next user prompt, all
 * trailing assistant, tool, and system messages are removed too (a tool message
 * takes its sub-agent traces with it).
 *
 * The deletion preserves the row IDs of all retained messages so clients can
 * continue to reference them for subsequent operations.
 *
 * @returns The current kept messages after deletion, in their original order.
 * @throws If the target message is not found, is not a user message, or the
 *         session does not exist.
 */
export function deleteMessagesFrom(sessionId: number, messageId: number): ChatMessage[] {
  if (!sessionExists(sessionId)) {
    throw new Error(`Session ${sessionId} not found.`);
  }

  const messages = loadSessionMessages(sessionId);
  const targetIndex = messages.findIndex((m) => m.id === messageId);
  if (targetIndex === -1) {
    throw new Error(`Message ${messageId} not found in session ${sessionId}.`);
  }

  const targetMessage = messages[targetIndex]!;
  if (targetMessage.role !== 'user') {
    throw new Error(`Message ${messageId} is not a user prompt; only user prompts can be deleted.`);
  }

  // Find the next user message after the target. Everything from the target
  // up to (but not including) that next user message is removed.
  let nextUserIndex = -1;
  for (let i = targetIndex + 1; i < messages.length; i += 1) {
    const candidate = messages[i];
    if (candidate && candidate.role === 'user') {
      nextUserIndex = i;
      break;
    }
  }

  const nextUserId = nextUserIndex === -1 ? null : (messages[nextUserIndex]!.id ?? null);

  const run = db.transaction(() => {
    stmtDeleteMessageRange.run(sessionId, messageId, nextUserId, nextUserId);
    stmtClearSessionTokenStats.run(sessionId);
  });
  run();

  return loadSessionMessages(sessionId);
}

// ---------------------------------------------------------------------------
// Recent files
// ---------------------------------------------------------------------------

/**
 * How many rows one session keeps in `session_recent_files`.
 *
 * WHY a cap at all: a long session can read hundreds of files, and the stub
 * re-injected after compaction is a handful of lines. Twenty-four rows is
 * enough to cover a working set while staying a rounding error in tokens.
 */
const RECENT_FILES_KEEP_PER_SESSION = 24;

/** The columns the recent-files load statement selects, in snake_case as stored. */
interface RecentFileDbRow {
  path: string;
  tool: string;
  hits: number;
  last_seen_at: number;
}

/**
 * Records that a session touched `filePath` with `tool`, bumping the hit
 * counter and the timestamp, and prunes the session back to
 * {@link RECENT_FILES_KEEP_PER_SESSION} rows — all in one transaction.
 *
 * Never throws. Recording is a diagnostic nicety: a failure here must never
 * fail the tool call that produced it, so bad ids, empty paths, and a session
 * that no longer exists (the foreign key rejects the insert) are all silent
 * no-ops.
 *
 * @param sessionId – Owning chat session. Sub-agents have none and never call this.
 * @param filePath  – The ABSOLUTE path of the file.
 * @param tool      – Tool name that touched it (`read_file`, `patch_file`, `write_file`).
 * @param now       – Epoch milliseconds to store; defaults to `Date.now()`.
 *                    Injectable so tests can order touches deterministically.
 */
export function recordTouchedFile(
  sessionId: number,
  filePath: string,
  tool: string,
  now?: number
): void {
  try {
    if (!Number.isInteger(sessionId)) return;
    if (typeof filePath !== 'string') return;
    const trimmedPath = filePath.trim();
    if (trimmedPath === '') return;
    const stamp = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
    const toolName = typeof tool === 'string' ? tool : '';

    // No statements means no table (or no permission to use it): the touch is
    // simply not remembered, which is exactly the pre-feature behaviour.
    const statements = getRecentFileStatements();
    if (statements === null) return;

    const run = db.transaction(() => {
      statements.upsert.run(sessionId, trimmedPath, toolName, stamp);
      statements.prune.run(sessionId, sessionId, RECENT_FILES_KEEP_PER_SESSION);
    });
    run();
  } catch (err) {
    // A recording failure is never worth failing a tool call over, and the
    // caller already wraps this — belt and braces, because a throw here would
    // abort the whole turn.
    try {
      debugLog.debug('recent-files-record-failed', {
        sessionId: Number.isInteger(sessionId) ? sessionId : null,
        tool: typeof tool === 'string' ? tool : null,
        error: err instanceof Error ? err.message : String(err),
      });
    } catch {
      // The logger itself is best-effort.
    }
  }
}

/**
 * Returns the most recently touched files of a session, newest first,
 * capped at `limit` rows.
 *
 * Rows are never written for a session id that was never created (the
 * foreign key rejects them), so an unknown session simply returns `[]` —
 * as does an unreadable database, since this is a read on a best-effort
 * reporting path.
 */
export function loadRecentFiles(sessionId: number, limit: number): RecentFileRow[] {
  try {
    if (!Number.isInteger(sessionId)) return [];
    if (typeof limit !== 'number' || !Number.isFinite(limit)) return [];
    const capped = Math.floor(limit);
    if (capped <= 0) return [];

    // No statements means no table (or a read-only database): an empty list is
    // the answer that costs the caller nothing — the compaction just gets no
    // stub.
    const statements = getRecentFileStatements();
    if (statements === null) return [];

    const rows = statements.load.all(sessionId, capped) as RecentFileDbRow[];
    return rows.map((row) => ({
      path: row.path,
      tool: row.tool,
      hits: row.hits,
      lastSeenAt: row.last_seen_at,
    }));
  } catch (err) {
    try {
      debugLog.debug('recent-files-load-failed', {
        sessionId: Number.isInteger(sessionId) ? sessionId : null,
        error: err instanceof Error ? err.message : String(err),
      });
    } catch {
      // The logger itself is best-effort.
    }
    return [];
  }
}

// ---------------------------------------------------------------------------
// Context pruning events
// ---------------------------------------------------------------------------

/**
 * Appends one row to `context_events`. NEVER throws: it is a measurement, and
 * must not fail the turn that is being measured.
 */
export function recordContextEvent(event: ContextEvent): void {
  try {
    db.prepare(
      'INSERT INTO context_events (session_id, request_id, agent_id, event, source, model, provider, window_tokens, tokens_before, tokens_after, item_count, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      event.sessionId ?? null,
      event.requestId ?? null,
      event.agentId ?? null,
      event.event,
      event.source ?? null,
      event.model ?? null,
      event.provider ?? null,
      event.windowTokens ?? null,
      event.tokensBefore ?? null,
      event.tokensAfter ?? null,
      event.itemCount ?? null,
      event.detail ? JSON.stringify(event.detail) : null
    );
  } catch (err) {
    try {
      debugLog.debug('context-event-not-recorded', {
        event: event.event,
        error: err instanceof Error ? err.message : String(err),
      });
    } catch {
      // The logger itself is best-effort.
    }
  }
}
