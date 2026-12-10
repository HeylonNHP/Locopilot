/**
 * The post-compaction notice ends with ONE instruction: "continue" for the
 * first compaction, the adaptive one from the threshold on, never both.
 */

import { describe, expect, test } from '@jest/globals';

import {
  COMPACTION_ADAPTIVE_DIRECTIVE,
  COMPACTION_ADAPTIVE_DIRECTIVE_THRESHOLD,
  COMPACTION_INITIAL_DIRECTIVE,
} from '../src/services/compact/constants.ts';
import { pickCompactionDirective } from '../src/services/compact/directive.ts';

describe('pickCompactionDirective', () => {
  test.each(['main', 'subAgent'])(
    '%s: the first compaction says to continue, and only that',
    (loop) => {
      const directive = pickCompactionDirective(1, loop);
      expect(directive).toBe(COMPACTION_INITIAL_DIRECTIVE[loop]);
      expect(directive).toMatch(/continue/i);
      expect(directive).not.toBe(COMPACTION_ADAPTIVE_DIRECTIVE);
    }
  );

  test.each(['main', 'subAgent'])(
    '%s: from the threshold on the adaptive directive REPLACES "continue"',
    (loop) => {
      for (const count of [
        COMPACTION_ADAPTIVE_DIRECTIVE_THRESHOLD,
        COMPACTION_ADAPTIVE_DIRECTIVE_THRESHOLD + 5,
      ]) {
        const directive = pickCompactionDirective(count, loop);
        expect(directive).toBe(COMPACTION_ADAPTIVE_DIRECTIVE);
        expect(directive).not.toMatch(/without asking for confirmation/i);
      }
    }
  );
});
