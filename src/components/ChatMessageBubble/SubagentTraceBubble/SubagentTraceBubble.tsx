'use client';
import React, { useEffect, useRef, useState } from 'react';

import type { SubagentContextUsage, SubagentStep } from '@/services/adapters/llmAdapter';

import { describeSubagentContext } from '@/app/lib/subagentContextLabel';
import { SubagentStepList } from '@/components/ChatMessageBubble/SubagentStepList';

import './SubagentTraceBubble.scss';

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
}

/**
 * One sub-agent's transcript: a collapsible block that follows its output as
 * it streams. A trace with steps is drawn step by step; a legacy trace (flat
 * text only) is drawn as it always was.
 */
export function SubagentTraceBubble({
  agentId,
  steps,
  content,
  contextUsage,
  live,
  finalTurn,
}: Props) {
  const [subagentCollapsed, setSubagentCollapsed] = useState(false);
  const traceRef = useRef<HTMLDivElement>(null);
  const contextLabel = contextUsage ? describeSubagentContext(contextUsage) : null;

  // Auto-scroll the subagent log to the bottom as new lines arrive.
  useEffect(() => {
    if (!subagentCollapsed && traceRef.current) {
      traceRef.current.scrollTop = traceRef.current.scrollHeight;
    }
  }, [steps, content, subagentCollapsed]);

  return (
    <div className="bubble-subagent-wrap">
      <div className="bubble-subagent">
        <button
          onClick={() => setSubagentCollapsed((c) => !c)}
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
        </button>
        {!subagentCollapsed && (
          <div ref={traceRef} className="bubble-subagent-scroll">
            {steps && steps.length > 0 ? (
              <SubagentStepList steps={steps} live={live} finalTurn={finalTurn} />
            ) : (
              <pre className="bubble-subagent-log">{content || 'Waiting...'}</pre>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
