/**
 * Which instruction the post-compaction notice ends with.
 *
 * ONE of two, never both: the first compactions say "continue the task", and
 * from `COMPACTION_ADAPTIVE_DIRECTIVE_THRESHOLD` on the notice says the
 * context limit is being hit repeatedly instead. Saying both put "continue
 * without asking" next to "consider changing your approach" in the same
 * message. Shared by the main chat loop and the sub-agent loop so they switch
 * at the same count.
 */

import {
  COMPACTION_ADAPTIVE_DIRECTIVE,
  COMPACTION_ADAPTIVE_DIRECTIVE_THRESHOLD,
  COMPACTION_INITIAL_DIRECTIVE,
} from './constants';

/** The loop a notice is written for: the user's own chat, or a delegated sub-agent. */
export type CompactionNoticeLoop = keyof typeof COMPACTION_INITIAL_DIRECTIVE;

/**
 * The directive for a notice written after the `compactions`-th compaction of
 * this run (counted from 1). The text has no leading space for the sub-agent's
 * initial directive and one for the others, so callers join it themselves.
 */
export function pickCompactionDirective(compactions: number, loop: CompactionNoticeLoop): string {
  return compactions >= COMPACTION_ADAPTIVE_DIRECTIVE_THRESHOLD
    ? COMPACTION_ADAPTIVE_DIRECTIVE
    : COMPACTION_INITIAL_DIRECTIVE[loop];
}
