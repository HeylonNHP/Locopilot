/**
 * The rules of a sub-agent's trace box (src/app/lib/subagentTraceBox.ts,
 * docs/SUBAGENT_BUBBLES_PLAN.md Phase 4): it follows new output only while
 * the user is at its bottom, it can show the start of the final report, and
 * the user can make it taller or shorter within limits (decision D4).
 */
import { describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  clampTraceHeight,
  isAtBottom,
  maxTraceHeight,
  nextFollowing,
  parseStoredTraceHeight,
  scrollTopToShow,
  TRACE_BOTTOM_SLACK_PX,
  TRACE_MIN_HEIGHT_PX,
} from '../src/app/lib/subagentTraceBox.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');

describe('isAtBottom: the box follows new output only from its end', () => {
  test.each([
    ['scrolled to the end', { scrollTop: 700, clientHeight: 300, scrollHeight: 1000 }, true],
    [
      'within the slack',
      { scrollTop: 700 - TRACE_BOTTOM_SLACK_PX, clientHeight: 300, scrollHeight: 1000 },
      true,
    ],
    [
      'one pixel past the slack',
      { scrollTop: 700 - TRACE_BOTTOM_SLACK_PX - 1, clientHeight: 300, scrollHeight: 1000 },
      false,
    ],
    ['scrolled to the top', { scrollTop: 0, clientHeight: 300, scrollHeight: 1000 }, false],
    [
      'content that fits has no scroll',
      { scrollTop: 0, clientHeight: 300, scrollHeight: 300 },
      true,
    ],
    [
      'a fractional end after zooming',
      { scrollTop: 699.5, clientHeight: 300, scrollHeight: 1000 },
      true,
    ],
  ])('%s', (_name, metrics, expected) => {
    expect(isAtBottom(metrics)).toBe(expected);
  });
});

describe('nextFollowing: only the user can stop the box following', () => {
  const at = (scrollTop) => ({ scrollTop, clientHeight: 300, scrollHeight: 1000 });

  test('at the bottom it follows, whoever moved it', () => {
    expect(nextFollowing(false, 0, at(700), false)).toBe(true);
    expect(nextFollowing(false, 0, at(700), true)).toBe(true);
  });

  test('the user scrolling up stops it', () => {
    expect(nextFollowing(true, 700, at(400), true)).toBe(false);
  });

  test('content growing below the view does not stop it (the scroll position is unchanged)', () => {
    expect(nextFollowing(true, 400, at(400), true)).toBe(true);
    expect(nextFollowing(true, 400, at(400), false)).toBe(true);
  });

  test('the page pulling the view up by itself does not stop it', () => {
    // Content shrank for a moment (the markdown component loading) and grew back.
    expect(nextFollowing(true, 700, at(0), false)).toBe(true);
  });

  test('the user scrolling down short of the bottom does not resume it', () => {
    expect(nextFollowing(false, 100, at(400), true)).toBe(false);
  });
});

describe('clampTraceHeight: the height the user can choose', () => {
  test('a height inside the limits is kept, rounded to a whole pixel', () => {
    expect(clampTraceHeight(450.4, 1000)).toBe(450);
  });

  test('never shorter than the minimum', () => {
    expect(clampTraceHeight(10, 1000)).toBe(TRACE_MIN_HEIGHT_PX);
    expect(clampTraceHeight(-500, 1000)).toBe(TRACE_MIN_HEIGHT_PX);
  });

  test('never taller than 90% of the window', () => {
    expect(maxTraceHeight(1000)).toBe(900);
    expect(clampTraceHeight(5000, 1000)).toBe(900);
  });

  test('a tiny window still allows the minimum', () => {
    expect(maxTraceHeight(50)).toBe(TRACE_MIN_HEIGHT_PX);
    expect(clampTraceHeight(400, 50)).toBe(TRACE_MIN_HEIGHT_PX);
  });
});

describe('parseStoredTraceHeight: what was saved', () => {
  test.each([
    [null, null],
    ['', null],
    ['abc', null],
    ['-20', null],
    ['0', null],
    ['12.5', null],
    ['1e3', null],
    ['99999999999999999999', null],
    ['480', 480],
    [' 480 ', 480],
  ])('%j → %j', (stored, expected) => {
    expect(parseStoredTraceHeight(stored)).toBe(expected);
  });
});

describe('scrollTopToShow: the start of the final report at the top of the box', () => {
  const metrics = { scrollTop: 100, clientHeight: 300, scrollHeight: 2000 };

  test('scrolls the element to the top, less the padding', () => {
    // The box's top is at 50 on the page; the report's at 450, so 400 below.
    expect(scrollTopToShow(50, 450, metrics, 8)).toBe(100 + 400 - 8);
  });

  test('never past the end', () => {
    expect(scrollTopToShow(0, 5000, metrics, 8)).toBe(1700);
  });

  test('never above the start', () => {
    expect(scrollTopToShow(50, -400, metrics, 8)).toBe(0);
  });
});

describe('the trace bubble applies the rules (source pins)', () => {
  const bubble = read(
    'src/components/ChatMessageBubble/SubagentTraceBubble/SubagentTraceBubble.tsx'
  );
  const styles = read(
    'src/components/ChatMessageBubble/SubagentTraceBubble/SubagentTraceBubble.scss'
  );
  const steps = read('src/components/ChatMessageBubble/SubagentStepList/SubagentStepList.scss');

  test('it scrolls only while following, and records following from the scroll position', () => {
    expect(bubble).toMatch(/followRef\.current = nextFollowing\(/);
    expect(bubble).toMatch(/if \(followRef\.current\) box\.scrollTop = box\.scrollHeight/);
    // The old rule scrolled to the end on every update, whatever the user did.
    expect(bubble).not.toMatch(
      /useEffect\(\(\) => {\s*if \(!subagentCollapsed && traceRef\.current\)/
    );
  });

  test('a final report is shown from its start, once per opening', () => {
    expect(bubble).toMatch(/querySelector<HTMLElement>\('\.subagent-steps-final'\)/);
    expect(bubble).toMatch(/reportShownRef\.current = true/);
  });

  test('the box is taller by default and has a resize bar', () => {
    expect(styles).not.toMatch(/max-height: 300px/);
    expect(styles).toMatch(/max-height: min\(60vh, 600px\)/);
    expect(bubble).toMatch(/<TraceResizeHandle/);
  });

  test('it keeps the end in view when the content grows after an update, deciding first', () => {
    expect(bubble).toMatch(
      /new ResizeObserver\(\(\) => {\s*updateFollowing\(box\);\s*if \(followRef\.current\) box\.scrollTop = box\.scrollHeight;/
    );
  });

  test('no scroll anchoring and no content-visibility: both move the view behind its back', () => {
    // Measured in Phase 4 (scripts/measure-subagent-trace.mjs): a placeholder
    // height for unseen turns stopped the box following and put the report
    // in the wrong place; anchoring read as the user scrolling up.
    expect(styles).toMatch(/overflow-anchor: none/);
    expect(steps).not.toMatch(/content-visibility/);
  });
});
