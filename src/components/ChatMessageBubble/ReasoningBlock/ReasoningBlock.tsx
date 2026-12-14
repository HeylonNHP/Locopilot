'use client';
import dynamic from 'next/dynamic';
import React, { memo, useEffect, useState } from 'react';

import { MarkdownErrorBoundary } from '@/components/ChatMessageBubble/MarkdownErrorBoundary';

import './ReasoningBlock.scss';

const MarkdownMessage = dynamic(() => import('@/components/MarkdownMessage'), {
  ssr: false,
  loading: () => null,
});

interface Props {
  /** The model's reasoning text. */
  text: string;
  /** Whether the reasoning is shown. The parent owns this state. */
  open: boolean;
  /** Called when the user clicks the toggle. */
  onToggle: () => void;
}

/**
 * A model's reasoning, behind a "Show/Hide reasoning (N chars)" toggle.
 *
 * CONTROLLED: the parent decides whether it is open, because the parent may
 * open it on its own (the assistant bubble opens it while there is reasoning
 * but no reply yet) and may offer a second way to toggle it (the assistant
 * bubble's "..." placeholder). Used by the assistant bubble; meant to be
 * reused by the sub-agent trace (docs/SUBAGENT_BUBBLES_PLAN.md).
 *
 * Like everything under ChatMessageBubble/, it must not read the chat context
 * (tests/message-memo.test.mjs).
 */
function ReasoningBlock({ text, open, onToggle }: Props) {
  // Two-pass rendering, as in ChatMessageBubble: the server render and the
  // first client render output a placeholder, so hydration never mismatches.
  const [markdownMounted, setMarkdownMounted] = useState(false);
  useEffect(() => {
    setMarkdownMounted(true);
  }, []);

  return (
    <div className="mb-4">
      <button type="button" onClick={onToggle} className="bubble-thinking-btn">
        {open ? 'Hide' : 'Show'} reasoning ({text.length} chars)
      </button>
      {open && (
        <div className="bubble-thinking-box">
          {markdownMounted ? (
            <MarkdownErrorBoundary>
              <MarkdownMessage source={text} className="markdown-message--thinking" />
            </MarkdownErrorBoundary>
          ) : (
            <div className="markdown-message--thinking" style={{ minHeight: '1.5em' }} />
          )}
        </div>
      )}
    </div>
  );
}

const MemoReasoningBlock = memo(ReasoningBlock);
export { MemoReasoningBlock as ReasoningBlock };
