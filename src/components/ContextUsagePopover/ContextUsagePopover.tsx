'use client';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import type { ContextBreakdown } from '@/types/contextBreakdown';

import { useClickOutsideEscape } from '@/app/hooks/useClickOutsideEscape';
import { fetchContextBreakdown } from '@/app/lib/contextBreakdownClient';
import {
  contextBarSegments,
  contextRows,
  contextTriggerPct,
  formatShare,
  formatTokenCount,
} from '@/app/lib/contextUsageFormat';

import './ContextUsagePopover.scss';

interface ContextUsagePopoverProps {
  anchorRef: React.RefObject<HTMLElement | null>;
  lastClickRef: React.RefObject<{ x: number; y: number } | null>;
  isOpen: boolean;
  onClose: () => void;
  /**
   * The server's reconciled snapshot for the last completed turn, or `null`
   * when none exists yet (a fresh session, or right after a compaction — the
   * server clears it because its Messages slice is stale). The degraded view
   * shows the live totals and says where the details come from.
   */
  breakdown: ContextBreakdown | null;
  /** Live token stats, used for the headline and the degraded view. */
  usedTokens: number;
  limitTokens: number | null;
  /** The conversation on screen, so the on-demand endpoint measures its messages. */
  sessionId: number | null;
  /** The conversation's model and provider; absent = the server's saved selection. */
  model?: string | null;
  providerId?: string | null;
}

const POPOVER_WIDTH = 304;
const PANEL_PADDING = 8;
const VIEWPORT_MARGIN = 16;

/**
 * The StatusBar popover behind the token-usage button: a compact breakdown of
 * what is filling the context window (Messages, System prompt, Skills, System
 * tools, MCP tools, Other, Autocompact buffer, Free space), rendered as a
 * stacked bar plus rows of `label · tokens · share`.
 *
 * It renders nothing but the server's numbers. The store snapshot (`done` SSE
 * event / session row) shows IMMEDIATELY, and the popover also asks
 * `GET /api/context-breakdown` when it opens (and on Refresh) for a snapshot
 * of the CURRENT state — after `/compact`, after a window or model change, or
 * in a fresh conversation there is no usable store snapshot, and the last
 * turn's would be stale. The on-demand answer is always an estimate (there is
 * no provider prompt count for a request that was not sent); a store snapshot
 * that arrives while the popover is open wins over an older fetch. The same
 * portal + anchor + click-outside pattern the other StatusBar popovers use.
 */
export default function ContextUsagePopover({
  anchorRef,
  lastClickRef,
  isOpen,
  onClose,
  breakdown,
  usedTokens,
  limitTokens,
  sessionId,
  model,
  providerId,
}: ContextUsagePopoverProps) {
  const [position, setPosition] = useState({ left: 0, bottom: 0, maxHeight: 400 });
  const panelRef = useRef<HTMLDivElement>(null);

  // On-demand snapshot state (see the fetch effect below).
  const [fetched, setFetched] = useState<ContextBreakdown | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  // The store snapshot as of the latest render, read from callbacks/effects
  // without making them depend on it.
  const storeBreakdownRef = useRef(breakdown);
  storeBreakdownRef.current = breakdown;
  // Whether a request is in flight, so a quick second Refresh click cannot
  // start an overlapping one before React has rendered `refreshing`.
  const refreshingRef = useRef(false);

  // A new or cleared store snapshot (a completed turn, a compaction) makes
  // any fetched estimate older than it — drop it so a measured snapshot is
  // never hidden behind an estimate. A snapshot that just went AWAY while the
  // popover is open (a compaction clears it) leaves nothing to show, so ask
  // the server for the new state instead of leaving the degraded note up.
  const previousBreakdownRef = useRef(breakdown);
  useEffect(() => {
    const previous = previousBreakdownRef.current;
    previousBreakdownRef.current = breakdown;
    setFetched(null);
    setRefreshError(false);
    if (isOpen && breakdown === null && previous !== null) {
      setRefreshTick((tick) => tick + 1);
    }
  }, [breakdown, isOpen]);

  // Closing clears the fetched snapshot and the request state; the next open
  // refetches.
  useEffect(() => {
    if (!isOpen) {
      setFetched(null);
      refreshingRef.current = false;
      setRefreshing(false);
      setRefreshError(false);
    }
  }, [isOpen]);

  // A different conversation / model / provider invalidates what was fetched
  // for the previous one.
  useEffect(() => {
    setFetched(null);
    setRefreshError(false);
  }, [sessionId, model, providerId]);

  // Ask the server for the current state on open and on Refresh. The request
  // is aborted when the popover closes or the parameters change; a late answer
  // is never applied after a newer store snapshot has landed.
  useEffect(() => {
    if (!isOpen) return;

    const controller = new AbortController();
    const storeAtStart = storeBreakdownRef.current;
    refreshingRef.current = true;
    setRefreshing(true);
    setRefreshError(false);

    fetchContextBreakdown(
      { sessionId, model: model ?? null, providerId: providerId ?? null },
      { signal: controller.signal }
    )
      .then((result) => {
        if (controller.signal.aborted) return;
        refreshingRef.current = false;
        setRefreshing(false);
        if (result === null) {
          setRefreshError(true);
          return;
        }
        if (storeBreakdownRef.current === storeAtStart) {
          setFetched(result);
        }
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        refreshingRef.current = false;
        setRefreshing(false);
        setRefreshError(true);
      });

    return () => controller.abort();
  }, [isOpen, refreshTick, sessionId, model, providerId]);

  const handleRefresh = useCallback(() => {
    if (refreshingRef.current) return;
    setRefreshTick((tick) => tick + 1);
  }, []);

  // Position above the token button, centred on the click point (or the
  // anchor for keyboard activation), clamped inside the viewport.
  useLayoutEffect(() => {
    if (!isOpen) return;

    const updatePosition = () => {
      const click = lastClickRef.current;
      const anchor = anchorRef.current;
      const anchorRect = anchor?.getBoundingClientRect() ?? null;

      const anchorX =
        click?.x ?? (anchorRect ? anchorRect.left + anchorRect.width / 2 : window.innerWidth / 2);
      const anchorTopY = click?.y ?? (anchorRect ? anchorRect.top : window.innerHeight);

      let left = anchorX - POPOVER_WIDTH / 2;
      if (left < VIEWPORT_MARGIN) {
        left = VIEWPORT_MARGIN;
      } else if (left + POPOVER_WIDTH > window.innerWidth - VIEWPORT_MARGIN) {
        left = window.innerWidth - POPOVER_WIDTH - VIEWPORT_MARGIN;
      }

      const bottom = window.innerHeight - anchorTopY + PANEL_PADDING;
      const availableHeight = anchorTopY - VIEWPORT_MARGIN;
      const maxHeight = Math.min(420, Math.max(180, availableHeight));

      setPosition({ left, bottom, maxHeight });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [isOpen, anchorRef, lastClickRef]);

  // Close on outside click / Escape; Escape returns focus to the token button.
  const handleClose = useCallback(() => {
    onClose();
    const trigger = anchorRef.current;
    if (trigger && typeof trigger.focus === 'function') {
      trigger.focus();
    }
  }, [anchorRef, onClose]);

  useClickOutsideEscape(panelRef, { isOpen, onClose: handleClose });

  if (!isOpen) return null;

  // The fetched snapshot is the current state; the store snapshot is the
  // fallback while it loads (or when it fails).
  const shown: ContextBreakdown | null = fetched ?? breakdown;
  const hasBreakdown = shown !== null;
  const used = hasBreakdown ? shown.usedTokens : Math.max(0, usedTokens);
  const limit = hasBreakdown ? shown.limitTokens : (limitTokens ?? 0);
  const hasLimit = limit > 0;
  const isEstimated = hasBreakdown ? shown.estimated : true;

  const headline = `${formatTokenCount(used)} / ${hasLimit ? formatTokenCount(limit) : '—'}${
    hasLimit ? ` (${formatShare(used, limit)})` : ''
  }`;

  const segments = hasBreakdown ? contextBarSegments(shown) : null;
  const triggerPct = hasBreakdown ? contextTriggerPct(shown) : null;
  const rows = hasBreakdown ? contextRows(shown) : null;

  // Degraded view: no snapshot yet — draw the one thing the live stats know
  // (used vs the rest of the window) and say what will fill in the rest.
  const degradedUsedPct = hasLimit ? Math.min(100, (used / limit) * 100) : 0;
  const degradedFree = hasLimit ? Math.max(0, limit - used) : 0;

  return createPortal(
    <div
      ref={panelRef}
      className="context-usage-popover"
      role="dialog"
      aria-label="Context window usage"
      style={{
        position: 'fixed',
        left: position.left,
        bottom: position.bottom,
        maxHeight: position.maxHeight,
        width: POPOVER_WIDTH,
      }}
    >
      <div className="context-usage-popover-header">
        <span className="context-usage-popover-title">Context window</span>
        <span className="context-usage-popover-headline">{headline}</span>
      </div>

      {hasLimit && (
        <div
          className="context-usage-bar"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={Math.round(limit)}
          aria-valuenow={Math.round(Math.min(used, limit))}
          aria-valuetext={`${formatTokenCount(used)} of ${formatTokenCount(limit)} tokens used`}
        >
          {segments
            ? segments.map((segment) => (
                <span
                  key={segment.key}
                  className={`context-usage-bar-seg context-usage-tone-${segment.key}`}
                  style={{ width: `${segment.widthPct}%` }}
                />
              ))
            : degradedUsedPct > 0 && (
                <span
                  className="context-usage-bar-seg context-usage-tone-in-use"
                  style={{ width: `${degradedUsedPct}%` }}
                />
              )}
          {triggerPct !== null && (
            <span
              className="context-usage-bar-trigger"
              style={{ left: `${triggerPct}%` }}
              title={`Auto-compacts at ${formatTokenCount(shown?.triggerTokens ?? 0)} tokens`}
              aria-hidden="true"
            />
          )}
        </div>
      )}

      {rows ? (
        <ul className="context-usage-rows">
          {rows.map((row, index) => {
            const isDividerBefore =
              index > 0 && rows[index - 1]?.key !== 'free' && row.key === 'buffer';
            return (
              <li
                key={row.key}
                className={`context-usage-row ${
                  row.key === 'buffer' || row.key === 'free' ? 'context-usage-row-tail' : ''
                } ${isDividerBefore ? 'context-usage-row-divided' : ''}`}
              >
                <span
                  className={`context-usage-swatch context-usage-tone-${row.key}`}
                  aria-hidden="true"
                />
                <span className="context-usage-row-label">{row.label}</span>
                <span className="context-usage-row-tokens">{formatTokenCount(row.tokens)}</span>
                <span className="context-usage-row-pct">{row.share}</span>
              </li>
            );
          })}
        </ul>
      ) : (
        <>
          {hasLimit && (
            <ul className="context-usage-rows">
              <li className="context-usage-row">
                <span
                  className="context-usage-swatch context-usage-tone-in-use"
                  aria-hidden="true"
                />
                <span className="context-usage-row-label">In use</span>
                <span className="context-usage-row-tokens">{formatTokenCount(used)}</span>
                <span className="context-usage-row-pct">{formatShare(used, limit)}</span>
              </li>
              <li className="context-usage-row context-usage-row-tail">
                <span className="context-usage-swatch context-usage-tone-free" aria-hidden="true" />
                <span className="context-usage-row-label">Free space</span>
                <span className="context-usage-row-tokens">{formatTokenCount(degradedFree)}</span>
                <span className="context-usage-row-pct">{formatShare(degradedFree, limit)}</span>
              </li>
            </ul>
          )}
          <p className="context-usage-note">
            {refreshing
              ? 'Measuring the context window…'
              : 'The itemised breakdown appears after the next reply.'}
          </p>
        </>
      )}

      <div className="context-usage-popover-footer">
        <div className="context-usage-footer-row">
          {isEstimated ? (
            <span className="context-usage-provenance context-usage-provenance-est">
              Estimated from local token counts
            </span>
          ) : (
            <span className="context-usage-provenance">Measured on the last reply</span>
          )}
          <button
            type="button"
            className="context-usage-refresh"
            onClick={handleRefresh}
            disabled={refreshing}
            title="Recalculate from the current conversation and settings"
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
        {hasBreakdown && shown.triggerTokens > 0 && hasLimit && (
          <span className="context-usage-trigger-note">
            Auto-compacts at {formatTokenCount(shown.triggerTokens)} (
            {formatShare(shown.triggerTokens, limit)})
          </span>
        )}
        {refreshError && !refreshing && (
          <span className="context-usage-note">Could not refresh the breakdown.</span>
        )}
      </div>
    </div>,
    document.body
  );
}
