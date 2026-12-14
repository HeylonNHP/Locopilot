/**
 * The rules of a sub-agent's trace box (docs/SUBAGENT_BUBBLES_PLAN.md,
 * Phase 4): when it follows new output, and how tall the user may make it.
 * Pure, so they are tested without a browser; `SubagentTraceBubble` applies
 * them.
 */

/**
 * How close to the end (in pixels) still counts as "at the bottom". A little
 * slack, because a box scrolled to its end can be a fraction of a pixel short
 * after zooming, and new text can arrive between the user's scroll and ours.
 */
export const TRACE_BOTTOM_SLACK_PX = 24;

/** The smallest height the user can drag the box to. */
export const TRACE_MIN_HEIGHT_PX = 120;

/** The largest height, as a share of the window's height. */
export const TRACE_MAX_HEIGHT_VIEWPORT_RATIO = 0.9;

/** How far one arrow-key press on the resize handle moves it. */
export const TRACE_HEIGHT_KEY_STEP_PX = 40;

/** Where the chosen height is kept, for every trace and every conversation. */
export const TRACE_HEIGHT_STORAGE_KEY = 'locopilot.subagentTraceHeight';

/** The scroll position of a box, as the DOM reports it. */
export interface ScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

/**
 * True when the box shows its end (within `TRACE_BOTTOM_SLACK_PX`). A box
 * whose content fits has no scroll and is always at the bottom.
 */
export function isAtBottom({ scrollTop, clientHeight, scrollHeight }: ScrollMetrics): boolean {
  return scrollHeight - clientHeight - scrollTop <= TRACE_BOTTOM_SLACK_PX;
}

/**
 * How long after the user's own input (a wheel, a touch, a key, a press on
 * the scroll bar) a scroll counts as theirs.
 */
export const TRACE_USER_SCROLL_WINDOW_MS = 1000;

/**
 * Whether the box keeps following new output after a scroll event. At the
 * bottom it follows. Otherwise it stops only when the USER moved the view up
 * (`userScrolled`: the event came soon after their own input). The page moves
 * the view by itself too, and none of that may stop following: the event of
 * our own scroll to the end can arrive after more content was drawn, and the
 * content can shrink for a moment (the markdown component loading), which
 * pulls the view up.
 */
export function nextFollowing(
  following: boolean,
  previousTop: number,
  metrics: ScrollMetrics,
  userScrolled: boolean
): boolean {
  if (isAtBottom(metrics)) return true;
  if (userScrolled && metrics.scrollTop < previousTop) return false;
  return following;
}

/** The tallest the box may be in a window of this height. */
export function maxTraceHeight(viewportHeight: number): number {
  return Math.max(
    TRACE_MIN_HEIGHT_PX,
    Math.floor(viewportHeight * TRACE_MAX_HEIGHT_VIEWPORT_RATIO)
  );
}

/** A height kept between the smallest allowed and the tallest the window allows, in whole pixels. */
export function clampTraceHeight(height: number, viewportHeight: number): number {
  const rounded = Math.round(height);
  return Math.min(maxTraceHeight(viewportHeight), Math.max(TRACE_MIN_HEIGHT_PX, rounded));
}

/**
 * The saved height, or null when none was saved or what was saved is not a
 * positive whole number of pixels (then the stylesheet's default applies).
 * It is clamped again where it is used, because the window may be smaller now.
 */
export function parseStoredTraceHeight(stored: string | null): number | null {
  if (stored === null || !/^\d+$/.test(stored.trim())) return null;
  const value = Number(stored.trim());
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * How far to scroll so the element at `elementTop` (both measured with
 * `getBoundingClientRect`) sits at the top of the box, less `padding`. Never
 * negative and never past the end.
 */
export function scrollTopToShow(
  boxTop: number,
  elementTop: number,
  metrics: ScrollMetrics,
  padding: number
): number {
  const wanted = metrics.scrollTop + (elementTop - boxTop) - padding;
  const end = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  return Math.min(end, Math.max(0, Math.round(wanted)));
}
