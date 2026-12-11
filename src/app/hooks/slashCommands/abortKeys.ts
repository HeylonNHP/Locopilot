/**
 * Sentinel key under which the in-flight /title and /dump AbortControllers
 * are registered in `abortControllersRef`. Real session IDs are positive
 * integers (the DB primary key), so a negative sentinel cannot collide.
 * `handleStop` deliberately ignores it (see `useActionHandlers`), so a Stop in
 * one conversation cannot cancel a command running for another.
 *
 * `/compact` does NOT use it: a compaction belongs to ONE conversation, so it
 * registers under that conversation's own stream key (`streamKeyFor`). That is
 * what lets the visible Stop button cancel exactly the compaction of the
 * conversation on screen, lets two conversations compact at once without
 * overwriting each other's controller, and lets deleting a conversation
 * cancel its compaction. A conversation never has a chat stream and a
 * compaction at the same time (each refuses to start while the other runs).
 *
 * Re-exported from `useSlashCommands.ts`, which is where the page imports it.
 */
export const COMPACTION_ABORT_KEY = Number.MIN_SAFE_INTEGER;
