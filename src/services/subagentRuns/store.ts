/**
 * Saved sub-agent runs: the real message history of a `run_subagents` agent,
 * kept so a stopped or failed agent can be resumed or read later.
 *
 * WHY a table of its own and not a column on the tool message: compaction and
 * the turn-start merge rewrite `messages` rows, and the saved history has to
 * outlive that. WHY the real wire history and not the UI trace: the trace
 * (`ChatMessage.subagentTraces`) is display-grade. It has no system prompt and
 * no provider tool-call ids, so it cannot be replayed to a model.
 *
 * The store takes its database as an argument (dependency injection), so it is
 * tested on an in-memory database and `history.ts` stays the only owner of the
 * real connection. Keys are server-made handles, never the agent ids the model
 * chooses: those repeat across calls and turns.
 */

import type Database from 'better-sqlite3';
import { randomBytes } from 'node:crypto';

import type { ChatMessage } from '@/services/adapters/llmAdapter';

import { SUBAGENT_RUN_MAX_PER_SESSION, SUBAGENT_RUN_RETENTION_MS } from '@/constants';

export type SubagentRunStatus = 'running' | 'stopped' | 'failed' | 'completed';

/** What a resumable run needs besides its messages. */
export interface SubagentRunState {
  messages: ChatMessage[];
  /** The agent's model-call counter; a resumed run carries on from it. */
  turn: number;
  /** The agent's own working directory when it was saved, if it had moved. */
  workingDirectory: string | null;
  compactionCount: number;
}

export interface SubagentRunRecord extends SubagentRunState {
  handle: string;
  sessionId: number;
  /** The `run_subagents` call that started it (provider id; may be empty). */
  parentToolCallId: string;
  agentId: string;
  status: SubagentRunStatus;
  /** Why it failed, when it did. */
  failure: string | null;
  createdAt: number;
  updatedAt: number;
}

/** A run without its messages: what a listing needs. */
export type SubagentRunSummary = Omit<SubagentRunRecord, 'messages'> & { messageCount: number };

export interface NewSubagentRun {
  sessionId: number;
  parentToolCallId: string;
  agentId: string;
}

export interface PruneOptions {
  /** Runs not touched for this long are deleted (a crashed `running` one included). */
  maxAgeMs: number;
  /** Each session keeps at most this many finished runs (the newest). */
  maxPerSession: number;
}

export interface SubagentRunStore {
  /** Starts a run in status `running`; returns its new handle. */
  create(run: NewSubagentRun): string;
  /** Replaces the run's saved state. Returns false when the handle is gone. */
  saveState(handle: string, state: SubagentRunState): boolean;
  setStatus(handle: string, status: SubagentRunStatus, failure?: string | null): boolean;
  /** The run, only if it belongs to `sessionId`; otherwise null. */
  get(handle: string, sessionId: number): SubagentRunRecord | null;
  listForSession(sessionId: number): SubagentRunSummary[];
  /** Deletes runs by age, and finished runs beyond the per-session cap. Returns rows deleted. */
  prune(options?: Partial<PruneOptions>): number;
}

const HANDLE_PREFIX = 'sa_';
const HANDLE_BYTES = 6;
const HANDLE_ATTEMPTS = 5;

export const SUBAGENT_RUNS_DDL = `
  CREATE TABLE IF NOT EXISTS subagent_runs (
      handle              TEXT    PRIMARY KEY,
      session_id          INTEGER NOT NULL,
      parent_tool_call_id TEXT    NOT NULL DEFAULT '',
      agent_id            TEXT    NOT NULL,
      status              TEXT    NOT NULL,
      turn                INTEGER NOT NULL DEFAULT 0,
      working_directory   TEXT,
      compaction_count    INTEGER NOT NULL DEFAULT 0,
      messages_json       TEXT    NOT NULL DEFAULT '[]',
      failure             TEXT,
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_subagent_runs_session
      ON subagent_runs (session_id, updated_at DESC);
`;

/** Creates the table. Call it once at startup, inside a non-fatal bootstrap step. */
export function ensureSubagentRunsTable(db: Database.Database): void {
  db.exec(SUBAGENT_RUNS_DDL);
}

/**
 * The copy of a history that is saved: everything a model was sent, minus what
 * would only bloat the row or is stale.
 *
 * - Images are replaced by a one-line note in the message text. Base64 is large
 *   and a resumed agent can fetch the image again.
 * - `budgetNote` is a per-turn figure that is wrong by the next turn (every
 *   compaction drops it too).
 * - `subagentTraces` is UI-only and never reaches a model.
 *
 * `pruned` marks are kept: they are data about what the model was sent.
 */
export function snapshotMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    const { images, budgetNote: _budgetNote, subagentTraces: _traces, ...rest } = message;
    void _budgetNote;
    void _traces;
    if (!images || images.length === 0) return rest;
    const note = `[${images.length} image${images.length === 1 ? '' : 's'} omitted from the saved copy of this sub-agent run]`;
    return { ...rest, content: rest.content ? `${rest.content}\n${note}` : note };
  });
}

interface RunRow {
  handle: string;
  session_id: number;
  parent_tool_call_id: string;
  agent_id: string;
  status: SubagentRunStatus;
  turn: number;
  working_directory: string | null;
  compaction_count: number;
  messages_json: string;
  failure: string | null;
  created_at: number;
  updated_at: number;
}

type SummaryRow = Omit<RunRow, 'messages_json'> & { message_count: number };

function summaryFromRow(row: SummaryRow): SubagentRunSummary {
  return {
    handle: row.handle,
    sessionId: row.session_id,
    parentToolCallId: row.parent_tool_call_id,
    agentId: row.agent_id,
    status: row.status,
    turn: row.turn,
    workingDirectory: row.working_directory,
    compactionCount: row.compaction_count,
    failure: row.failure,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messageCount: row.message_count,
  };
}

function newHandle(): string {
  return HANDLE_PREFIX + randomBytes(HANDLE_BYTES).toString('hex');
}

/** Builds the store over `db`. `now` is injectable so tests control time. */
export function createSubagentRunStore(
  db: Database.Database,
  now: () => number = Date.now
): SubagentRunStore {
  const insert = db.prepare(
    `INSERT INTO subagent_runs
       (handle, session_id, parent_tool_call_id, agent_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'running', ?, ?)`
  );
  const update = db.prepare(
    `UPDATE subagent_runs
        SET turn = ?, working_directory = ?, compaction_count = ?, messages_json = ?, updated_at = ?
      WHERE handle = ?`
  );
  const updateStatus = db.prepare(
    'UPDATE subagent_runs SET status = ?, failure = ?, updated_at = ? WHERE handle = ?'
  );
  const select = db.prepare('SELECT * FROM subagent_runs WHERE handle = ? AND session_id = ?');
  const list = db.prepare(
    `SELECT handle, session_id, parent_tool_call_id, agent_id, status, turn, working_directory,
            compaction_count, failure, created_at, updated_at,
            json_array_length(messages_json) AS message_count
       FROM subagent_runs WHERE session_id = ? ORDER BY updated_at DESC, handle ASC`
  );
  // Age applies to a `running` row too: one left behind by a crash would
  // otherwise stay forever. The per-session cap below spares running rows.
  const deleteOld = db.prepare('DELETE FROM subagent_runs WHERE updated_at < ?');
  const deleteOverCap = db.prepare(
    `DELETE FROM subagent_runs
      WHERE status != 'running'
        AND handle IN (
          SELECT handle FROM (
            SELECT handle, ROW_NUMBER() OVER (
                     PARTITION BY session_id ORDER BY updated_at DESC, handle ASC) AS position
              FROM subagent_runs WHERE status != 'running'
          ) WHERE position > ?
        )`
  );

  return {
    create(run) {
      const at = now();
      for (let attempt = 0; attempt < HANDLE_ATTEMPTS; attempt += 1) {
        const handle = newHandle();
        try {
          insert.run(handle, run.sessionId, run.parentToolCallId, run.agentId, at, at);
          return handle;
        } catch (err) {
          // A clash on the primary key is the only error worth another handle.
          const code = (err as { code?: string }).code;
          if (code !== 'SQLITE_CONSTRAINT_PRIMARYKEY') throw err;
        }
      }
      throw new Error('could not make a unique sub-agent run handle');
    },

    saveState(handle, state) {
      const result = update.run(
        state.turn,
        state.workingDirectory,
        state.compactionCount,
        JSON.stringify(snapshotMessages(state.messages)),
        now(),
        handle
      );
      return result.changes > 0;
    },

    setStatus(handle, status, failure = null) {
      return updateStatus.run(status, failure, now(), handle).changes > 0;
    },

    get(handle, sessionId) {
      const row = select.get(handle, sessionId) as RunRow | undefined;
      if (!row) return null;
      const messages = JSON.parse(row.messages_json) as ChatMessage[];
      const { messageCount: _messageCount, ...summary } = summaryFromRow({
        ...row,
        message_count: messages.length,
      });
      void _messageCount;
      return { ...summary, messages };
    },

    listForSession(sessionId) {
      return (list.all(sessionId) as SummaryRow[]).map(summaryFromRow);
    },

    prune(options = {}) {
      const maxAgeMs = options.maxAgeMs ?? SUBAGENT_RUN_RETENTION_MS;
      const maxPerSession = options.maxPerSession ?? SUBAGENT_RUN_MAX_PER_SESSION;
      return deleteOld.run(now() - maxAgeMs).changes + deleteOverCap.run(maxPerSession).changes;
    },
  };
}
