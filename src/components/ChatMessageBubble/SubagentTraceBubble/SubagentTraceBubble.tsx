'use client';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import type {
  SubagentContextUsage,
  SubagentSavedRun,
  SubagentStep,
} from '@/services/adapters/llmAdapter';

import { describeSubagentContext } from '@/app/lib/subagentContextLabel';
import {
  nextFollowing,
  scrollTopToShow,
  TRACE_USER_SCROLL_WINDOW_MS,
} from '@/app/lib/subagentTraceBox';
import { SubagentStepList } from '@/components/ChatMessageBubble/SubagentStepList';

import { TraceResizeHandle } from './TraceResizeHandle';
import { useTraceHeight } from './useTraceHeight';

import './SubagentTraceBubble.scss';

/** The box's top padding: the report's heading is shown just below it. */
const REPORT_SCROLL_PADDING_PX = 8;

interface Props {
  /** The agent's canonical id, shown on the toggle. */
  agentId: string;
  /** What the agent did, step by step (traces written since Phase 1). */
  steps?: SubagentStep[] | undefined;
  /** LEGACY: the flat text of a trace saved before steps existed. */
  content?: string | undefined;
  /** How full the agent's context is, while it runs (absent once the turn is saved). */
  contextUsage?: SubagentContextUsage | undefined;
  /** True on the live card of a running call; false on a saved result. */
  live: boolean;
  /** The turn of the agent's final report, once it has one (Phase 3). */
  finalTurn?: number | undefined;
  /** The saved run a stopped or failed agent can be resumed from. */
  savedRun?: SubagentSavedRun | undefined;
}

/**
 * One sub-agent's transcript: a collapsible block. A trace with steps is drawn
 * step by step; a legacy trace (flat text only) is drawn as it always was.
 *
 * Scrolling (Phase 4): the box follows new output only while the user is at
 * its bottom; scrolling up stops that, and scrolling back down resumes it.
 * Once the agent has a final report, the box shows the START of the report
 * (once, so a user who scrolls away is not pulled back); a saved trace with a
 * report opens there too. A trace without one opens at its end.
 *
 * Height (decision D4): taller by default than before, and resizable with the
 * bar under it; the chosen height applies to every trace.
 */
export function SubagentTraceBubble({
  agentId,
  steps,
  content,
  contextUsage,
  live,
  finalTurn,
  savedRun,
}: Props) {
  const [subagentCollapsed, setSubagentCollapsed] = useState(false);
  const traceRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const contextLabel = contextUsage ? describeSubagentContext(contextUsage) : null;
  const { height, setHeight, commit } = useTraceHeight();

  // True while the box shows its end: only then does new output scroll it.
  const followRef = useRef(true);
  // The scroll position at the last scroll event, to tell up from down.
  const lastTopRef = useRef(0);
  // When the user last touched the box (wheel, touch, key, scroll bar).
  const userInputAtRef = useRef(Number.NEGATIVE_INFINITY);
  const noteUserInput = useCallback(() => {
    userInputAtRef.current = performance.now();
  }, []);
  // True once the report's start has been shown since the box last opened.
  const reportShownRef = useRef(false);

  // Records whether the box still follows, from where it is now. Called on a
  // scroll event AND before the box snaps to its end: the user's scroll up and
  // new content can land in the same frame, before the scroll event is sent.
  const updateFollowing = useCallback((box: HTMLDivElement) => {
    const userScrolled = performance.now() - userInputAtRef.current <= TRACE_USER_SCROLL_WINDOW_MS;
    followRef.current = nextFollowing(followRef.current, lastTopRef.current, box, userScrolled);
    lastTopRef.current = box.scrollTop;
  }, []);

  const onScroll = useCallback(() => {
    const box = traceRef.current;
    if (box) updateFollowing(box);
  }, [updateFollowing]);

  // Before the browser paints, so the box never flashes at the wrong place.
  useLayoutEffect(() => {
    const box = traceRef.current;
    if (subagentCollapsed || !box) return;
    if (finalTurn !== undefined) {
      if (reportShownRef.current) return;
      reportShownRef.current = true;
      followRef.current = false;
      const report = box.querySelector<HTMLElement>('.subagent-steps-final');
      if (report) {
        box.scrollTop = scrollTopToShow(
          box.getBoundingClientRect().top,
          report.getBoundingClientRect().top,
          box,
          REPORT_SCROLL_PADDING_PX
        );
        return;
      }
    }
    if (followRef.current) box.scrollTop = box.scrollHeight;
  }, [steps, content, subagentCollapsed, finalTurn]);

  // The content also grows AFTER an update is drawn: the markdown is drawn a
  // moment later, and the user may make the box shorter. While following,
  // keep the end in view whenever the content or the box changes size.
  useEffect(() => {
    const box = traceRef.current;
    const inner = contentRef.current;
    if (subagentCollapsed || !box || !inner || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      updateFollowing(box);
      if (followRef.current) box.scrollTop = box.scrollHeight;
    });
    observer.observe(inner);
    observer.observe(box);
    return () => observer.disconnect();
  }, [subagentCollapsed, updateFollowing]);

  const toggleCollapsed = useCallback(() => {
    setSubagentCollapsed((collapsed) => {
      // Reopened: the box is drawn anew, so show the report (or the end) again.
      if (collapsed) {
        reportShownRef.current = false;
        lastTopRef.current = 0;
        followRef.current = true;
      }
      return !collapsed;
    });
  }, []);

  const resetHeight = useCallback(() => commit(null), [commit]);

  return (
    <div className="bubble-subagent-wrap">
      <div className="bubble-subagent">
        <button
          onClick={toggleCollapsed}
          className={
            subagentCollapsed
              ? 'bubble-subagent-toggle'
              : 'bubble-subagent-toggle bubble-subagent-toggle-open'
          }
        >
          <span>{subagentCollapsed ? '▶' : '▼'}</span>
          <span>🤖 {agentId || 'unknown'}</span>
          {contextLabel && (
            <span
              className={
                contextLabel.nearCompaction
                  ? 'bubble-subagent-context bubble-subagent-context-near'
                  : 'bubble-subagent-context'
              }
              title={contextLabel.title}
            >
              {contextLabel.text}
            </span>
          )}
          {savedRun && !live && (
            <span
              className="bubble-subagent-context bubble-subagent-context-near"
              title={`This agent ${savedRun.status === 'failed' ? 'failed' : 'was stopped'} and its work is saved as ${savedRun.handle}. The model can continue it with resume_subagent.`}
            >
              ↻ resumable
            </span>
          )}
        </button>
        {!subagentCollapsed && (
          <>
            <div
              ref={traceRef}
              className="bubble-subagent-scroll"
              style={height === null ? undefined : { maxHeight: height }}
              onScroll={onScroll}
              onWheel={noteUserInput}
              onTouchMove={noteUserInput}
              onPointerDown={noteUserInput}
              onKeyDown={noteUserInput}
            >
              <div ref={contentRef}>
                {steps && steps.length > 0 ? (
                  <SubagentStepList steps={steps} live={live} finalTurn={finalTurn} />
                ) : (
                  <pre className="bubble-subagent-log">{content || 'Waiting...'}</pre>
                )}
              </div>
            </div>
            <TraceResizeHandle
              boxRef={traceRef}
              height={height}
              onResize={setHeight}
              onCommit={commit}
              onReset={resetHeight}
            />
          </>
        )}
      </div>
    </div>
  );
}
