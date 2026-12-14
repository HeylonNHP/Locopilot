/**
 * How much of a long text a sub-agent's tool card shows before "Show all"
 * (docs/SUBAGENT_BUBBLES_PLAN.md, Phase 2, decision D5).
 *
 * The cut is for DISPLAY only: the full text is in the trace, and the card
 * says what it left out ("Showing the first 2,000 of 48,113 characters"), so a
 * shortened view never reads as the whole thing.
 *
 * Pure, no imports: the browser bundle and the tests use it as it is.
 */

/** Which end of the text is shown when it is cut. */
export type ClipEnd = 'start' | 'end';

export interface ClippedView {
  /** The part shown. The whole text when nothing was cut. */
  shown: string;
  /** How many characters are not shown; 0 when nothing was cut. */
  hiddenChars: number;
  /** The text's full length. */
  totalChars: number;
}

/**
 * The part of `text` to show within `limit` characters, from its start (a
 * result, arguments) or its end (progress, where the newest lines matter).
 * A limit that is not a positive integer shows everything rather than nothing.
 */
export function clipText(text: string, limit: number, keep: ClipEnd): ClippedView {
  const totalChars = text.length;
  if (!Number.isInteger(limit) || limit <= 0 || totalChars <= limit) {
    return { shown: text, hiddenChars: 0, totalChars };
  }
  const shown = keep === 'start' ? text.slice(0, limit) : text.slice(totalChars - limit);
  return { shown, hiddenChars: totalChars - limit, totalChars };
}

// One fixed locale, so the server's first render and the browser's agree.
const COUNT = new Intl.NumberFormat('en-AU');

/** "Showing the first 2,000 of 48,113 characters." / "…the last…". */
export function describeClip(view: ClippedView, keep: ClipEnd): string {
  const shownChars = view.totalChars - view.hiddenChars;
  const which = keep === 'start' ? 'first' : 'last';
  return `Showing the ${which} ${COUNT.format(shownChars)} of ${COUNT.format(view.totalChars)} characters.`;
}

/** The label of the control that shows everything. */
export function showAllLabel(view: ClippedView): string {
  return `Show all (${COUNT.format(view.totalChars)} characters)`;
}

/**
 * A tool's arguments for reading: indented JSON when the text is JSON, the
 * text as it came otherwise (a model can send arguments that do not parse,
 * and the card must still show what was sent).
 */
export function formatToolArguments(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null ? JSON.stringify(parsed, null, 2) : text;
  } catch {
    return text;
  }
}
