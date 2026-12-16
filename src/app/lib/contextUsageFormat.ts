/**
 * Pure display formatting for the context-usage popover.
 *
 * Everything here is a pure function of the server's `ContextBreakdown` (or
 * plain numbers), so the formatting rules — the compact token labels, the
 * percentage wording, the bar geometry and the trigger tick — are pinned by
 * tests without rendering React. The component does no arithmetic of its own.
 */

import type { ContextBreakdown, ContextSliceKey } from '@/types/contextBreakdown';

/** Row labels. `other` is the residual the provider counted but no slice explains. */
export const CONTEXT_SLICE_LABELS: Record<ContextSliceKey, string> = {
  messages: 'Messages',
  systemPrompt: 'System prompt',
  skills: 'Skills',
  systemTools: 'System tools',
  mcpTools: 'MCP tools',
  other: 'Other',
};

export const CONTEXT_BUFFER_LABEL = 'Autocompact buffer';
export const CONTEXT_FREE_LABEL = 'Free space';

/**
 * Compact token label in the style every comparable tool uses: `682`,
 * `13.9k`, `934.6k`, `1.0M`. Whole tokens below 1 000 so small counts stay
 * exact; one decimal above that. A value that would round to `1000.0k` is
 * promoted to `1.0M` so the label never grows a fourth digit.
 */
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 999_950) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(Math.round(value));
}

/**
 * A part's share of the window as a percentage label (`13.9%`, `93.5%`).
 * `—` when the window is unknown (0): a share of nothing is not a number, and
 * a stand-in would read as a real percentage.
 */
export function formatShare(tokens: number, limit: number): string {
  if (!Number.isFinite(limit) || limit <= 0) return '—';
  const pct = (Math.max(0, tokens) / limit) * 100;
  if (pct > 0 && pct < 0.05) return '<0.1%';
  return `${pct.toFixed(1)}%`;
}

/** One drawn region of the stacked bar. `free` is the track itself, never a segment. */
export interface ContextBarSegment {
  key: ContextSliceKey | 'buffer';
  /** Width as a percentage of the bar (0–100); the segments never sum past 100. */
  widthPct: number;
}

/**
 * Turn a breakdown into the bar's segments, in display order (used slices,
 * then the compaction buffer). Widths are a share of the WINDOW, clamped so
 * the segments can never overflow the track when a turn ran over its limit;
 * whatever is left over is the free-space track.
 */
export function contextBarSegments(breakdown: ContextBreakdown): ContextBarSegment[] {
  const limit = breakdown.limitTokens;
  if (!Number.isFinite(limit) || limit <= 0) return [];

  const segments: ContextBarSegment[] = [];
  let remaining = 100;

  const push = (key: ContextBarSegment['key'], tokens: number): void => {
    if (remaining <= 0 || !Number.isFinite(tokens) || tokens <= 0) return;
    const widthPct = Math.min(remaining, (tokens / limit) * 100);
    if (widthPct <= 0) return;
    segments.push({ key, widthPct });
    remaining -= widthPct;
  };

  for (const slice of breakdown.slices) {
    push(slice.key, slice.tokens);
  }
  push('buffer', breakdown.bufferTokens);

  return segments;
}

/**
 * Where the auto-compaction trigger sits on the bar, as a percentage, or
 * `null` when there is nothing useful to draw (unknown window, or a trigger
 * clipped at the end). Matches `computeCompactionTriggerTokens`: the window
 * minus the reserved reply margin, never later than 97 %.
 */
export function contextTriggerPct(breakdown: ContextBreakdown): number | null {
  const limit = breakdown.limitTokens;
  if (!Number.isFinite(limit) || limit <= 0) return null;
  if (!Number.isFinite(breakdown.triggerTokens) || breakdown.triggerTokens <= 0) return null;
  const pct = (breakdown.triggerTokens / limit) * 100;
  if (pct <= 0 || pct >= 100) return null;
  return pct;
}

/** The rows the popover shows for a breakdown (labels + tokens + share). */
export interface ContextRow {
  /** A slice key, or `buffer` / `free`. */
  key: ContextSliceKey | 'buffer' | 'free';
  label: string;
  tokens: number;
  /** Share of the window, formatted; `—` when the window is unknown. */
  share: string;
}

/**
 * The ordered rows: slices (zero-token rows hidden, except Messages —
 * "nothing said yet" is a measurement), then the compaction buffer and free
 * space when the window is known.
 */
export function contextRows(breakdown: ContextBreakdown): ContextRow[] {
  const limit = breakdown.limitTokens;
  const rows: ContextRow[] = [];

  for (const slice of breakdown.slices) {
    if (slice.tokens <= 0 && slice.key !== 'messages') continue;
    rows.push({
      key: slice.key,
      label: CONTEXT_SLICE_LABELS[slice.key],
      tokens: slice.tokens,
      share: formatShare(slice.tokens, limit),
    });
  }

  if (limit > 0) {
    rows.push(
      {
        key: 'buffer',
        label: CONTEXT_BUFFER_LABEL,
        tokens: breakdown.bufferTokens,
        share: formatShare(breakdown.bufferTokens, limit),
      },
      {
        key: 'free',
        label: CONTEXT_FREE_LABEL,
        tokens: breakdown.freeTokens,
        share: formatShare(breakdown.freeTokens, limit),
      }
    );
  }

  return rows;
}
