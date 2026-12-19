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

/** Starts a saved run, or returns null when there is no store or it fails. */
export function openAgentCheckpoint(
  store: SubagentRunStore | null,
  run: NewSubagentRun
): AgentCheckpoint | null {
  if (!store) return null;
  let handle: string;
  try {
    handle = store.create(run);
  } catch (err) {
    logFailure('create', err);
    return null;
  }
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
      try {
        store.setStatus(handle, status, failure);
      } catch (err) {
        logFailure('finish', err);
      }
    },
  };
}
