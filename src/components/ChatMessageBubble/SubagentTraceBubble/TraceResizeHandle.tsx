'use client';
import React, { useCallback, useRef } from 'react';

import {
  clampTraceHeight,
  TRACE_HEIGHT_KEY_STEP_PX,
  TRACE_MIN_HEIGHT_PX,
} from '@/app/lib/subagentTraceBox';

interface Props {
  /** The box being resized: its drawn height is where a drag starts. */
  boxRef: React.RefObject<HTMLDivElement | null>;
  /** The height the user chose, or null while the stylesheet's default applies. */
  height: number | null;
  /** A new height while dragging (not saved yet). */
  onResize: (height: number) => void;
  /** The height the user settled on: saved. */
  onCommit: (height: number) => void;
  /** Back to the default (a double-click). */
  onReset: () => void;
}

/**
 * The bar under a trace that makes it taller or shorter (decision D4): drag it,
 * or focus it and press the up and down arrows; a double-click goes back to
 * the default height. It sets the box's MAXIMUM height, so a short trace
 * never gains empty space.
 */
export function TraceResizeHandle({ boxRef, height, onResize, onCommit, onReset }: Props) {
  const drag = useRef<{ startY: number; startHeight: number; latest: number } | null>(null);

  const drawnHeight = useCallback(
    () => boxRef.current?.getBoundingClientRect().height ?? TRACE_MIN_HEIGHT_PX,
    [boxRef]
  );

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      const startHeight = drawnHeight();
      drag.current = { startY: event.clientY, startHeight, latest: startHeight };
    },
    [drawnHeight]
  );

  const onPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const current = drag.current;
      if (!current) return;
      const next = clampTraceHeight(
        current.startHeight + (event.clientY - current.startY),
        window.innerHeight
      );
      current.latest = next;
      onResize(next);
    },
    [onResize]
  );

  const endDrag = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const current = drag.current;
      if (!current) return;
      drag.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      // A click without a move changes nothing and saves nothing.
      if (current.latest !== current.startHeight) onCommit(current.latest);
    },
    [onCommit]
  );

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      let step = 0;
      if (event.key === 'ArrowDown') step = TRACE_HEIGHT_KEY_STEP_PX;
      else if (event.key === 'ArrowUp') step = -TRACE_HEIGHT_KEY_STEP_PX;
      else return;
      event.preventDefault();
      onCommit(clampTraceHeight(drawnHeight() + step, window.innerHeight));
    },
    [drawnHeight, onCommit]
  );

  return (
    <div
      className="bubble-subagent-resize"
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize the trace (drag, or use the up and down arrows; double-click for the default)"
      aria-valuemin={TRACE_MIN_HEIGHT_PX}
      aria-valuenow={height ?? undefined}
      tabIndex={0}
      title="Drag to resize · double-click for the default height"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
    />
  );
}
