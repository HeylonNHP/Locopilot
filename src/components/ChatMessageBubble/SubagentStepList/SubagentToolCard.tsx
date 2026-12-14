'use client';
import React, { useCallback, useState } from 'react';

import type { SubagentStep } from '@/services/adapters/llmAdapter';

import { formatToolArguments } from '@/app/lib/clipText';
import {
  SUBAGENT_TOOL_ARGS_PREVIEW_CHARS,
  SUBAGENT_TOOL_PROGRESS_TAIL_CHARS,
  SUBAGENT_TOOL_RESULT_PREVIEW_CHARS,
} from '@/constants';

import { ClippedText } from './ClippedText';

type ToolStep = Extract<SubagentStep, { kind: 'tool' }>;

interface Props {
  step: ToolStep;
  /**
   * True while the call is running (the live card). A card with no result on
   * a SAVED trace was interrupted, and must not look as if it still runs.
   */
  live: boolean;
}

/** The card's state, from its result and whether the call is still live. */
function statusOf(step: ToolStep, live: boolean): { label: string; tone: string } {
  if (!step.result) {
    return live
      ? { label: 'running…', tone: 'running' }
      : { label: 'no result (interrupted)', tone: 'interrupted' };
  }
  return step.result.isError ? { label: 'failed', tone: 'error' } : { label: 'done', tone: 'done' };
}

/**
 * One tool a sub-agent ran (docs/SUBAGENT_BUBBLES_PLAN.md, Phase 2): its name
 * and state, its arguments (closed until opened), its progress lines (the
 * newest part) and its result (the first part). Each long part shows a
 * "Show all" control; the full text is in the trace (decision D5).
 *
 * Everything is plain preformatted text, never markdown: a result can be a
 * whole web page, and "Show all" must stay cheap to draw.
 */
export function SubagentToolCard({ step, live }: Props) {
  const [argumentsOpen, setArgumentsOpen] = useState(false);
  const toggleArguments = useCallback(() => setArgumentsOpen((previous) => !previous), []);
  const status = statusOf(step, live);
  const images = step.result?.images ?? 0;

  return (
    <div className={`subagent-tool-card subagent-tool-card-${status.tone}`}>
      <div className="subagent-tool-card-header">
        <span className="subagent-tool-card-name">🔧 {step.name || 'unnamed tool'}</span>
        <span className="subagent-tool-card-status">{status.label}</span>
        {images > 0 && (
          <span className="subagent-tool-card-images">
            · {images} image{images === 1 ? '' : 's'} (not kept in the trace)
          </span>
        )}
        <button
          type="button"
          className="subagent-tool-card-toggle"
          aria-expanded={argumentsOpen}
          onClick={toggleArguments}
        >
          {argumentsOpen ? 'Hide arguments' : 'Arguments'}
        </button>
      </div>
      {argumentsOpen && (
        <ClippedText
          text={formatToolArguments(step.arguments)}
          limit={SUBAGENT_TOOL_ARGS_PREVIEW_CHARS}
          keep="start"
          className="subagent-tool-card-arguments"
        />
      )}
      {step.progress && (
        <ClippedText
          text={step.progress}
          limit={SUBAGENT_TOOL_PROGRESS_TAIL_CHARS}
          keep="end"
          className="subagent-tool-card-progress"
        />
      )}
      {step.result && step.result.text && (
        <ClippedText
          text={step.result.text}
          limit={SUBAGENT_TOOL_RESULT_PREVIEW_CHARS}
          keep="start"
          className={
            step.result.isError
              ? 'subagent-tool-card-result subagent-tool-card-result-error'
              : 'subagent-tool-card-result'
          }
        />
      )}
    </div>
  );
}
