/**
 * One agent's handle on its saved run: a thin wrapper over the store that can
 * never break the run it is saving.
 *
 * WHY swallow errors: saving a checkpoint is a convenience for a later resume.
 * A full disk or a locked database must cost the user the resume, not the
 * sub-agent's work, so a failure is logged and the run carries on.
 */

import { debugLog } from '@/app/lib/debugLogger';

import type {
  NewSubagentRun,
  SubagentRunState,
  SubagentRunStatus,
  SubagentRunStore,
} from './store';

export interface AgentCheckpoint {
  readonly handle: string;
  /** Saves the agent's current state. Never throws. */
  save(state: SubagentRunState): void;
  /** Records how the run ended. Never throws. */
  finish(status: Exclude<SubagentRunStatus, 'running'>, failure?: string | null): void;
}

function logFailure(what: string, err: unknown): void {
  try {
    debugLog.debug('subagent-run-checkpoint-failed', {
      what,
      error: err instanceof Error ? err.message : String(err),
    });
  } catch {
    // The logger itself is best-effort.
  }
}

/**
 * Handles of runs a sub-agent loop is working on in this process. A row marked
 * `running` that is NOT in here was left behind by a crash, so it is resumable;
 * one that is in here is live, and resuming it would run the agent twice.
 */
const activeHandles = new Set<string>();

export function isRunActive(handle: string): boolean {
  return activeHandles.has(handle);
}

/** Starts a saved run, or returns null when there is no store or it fails. */
export function openAgentCheckpoint(
  store: SubagentRunStore | null,
  run: NewSubagentRun
): AgentCheckpoint | null {
  if (!store) return null;
  try {
    return wrapRun(store, store.create(run));
  } catch (err) {
    logFailure('create', err);
    return null;
  }
}

/** Continues a saved run under its own handle: marks it `running` again. */
export function resumeAgentCheckpoint(
  store: SubagentRunStore | null,
  handle: string
): AgentCheckpoint | null {
  if (!store) return null;
  try {
    store.setStatus(handle, 'running');
    return wrapRun(store, handle);
  } catch (err) {
    logFailure('resume', err);
    return null;
  }
}

function wrapRun(store: SubagentRunStore, handle: string): AgentCheckpoint {
  activeHandles.add(handle);
  return {
    handle,
    save(state) {
      try {
        store.saveState(handle, state);
      } catch (err) {
        logFailure('save', err);
      }
    },
    finish(status, failure = null) {
      activeHandles.delete(handle);
      try {
        store.setStatus(handle, status, failure);
      } catch (err) {
        logFailure('finish', err);
      }
    },
  };
}
