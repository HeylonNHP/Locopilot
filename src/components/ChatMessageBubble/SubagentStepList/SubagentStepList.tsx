'use client';
import dynamic from 'next/dynamic';
import React, { memo, useCallback, useEffect, useState } from 'react';

import type { SubagentStep } from '@/services/adapters/llmAdapter';

import { MarkdownErrorBoundary } from '@/components/ChatMessageBubble/MarkdownErrorBoundary';
import { ReasoningBlock } from '@/components/ChatMessageBubble/ReasoningBlock';

import './SubagentStepList.scss';

const MarkdownMessage = dynamic(() => import('@/components/MarkdownMessage'), {
  ssr: false,
  loading: () => null,
});

interface Props {
  steps: SubagentStep[];
}

/** One turn's steps, with where each sits in the whole list (its React key). */
interface TurnGroup {
  turn: number;
  first: number;
  steps: SubagentStep[];
}

/** Consecutive steps of one turn form a group; steps are appended in turn order. */
function groupByTurn(steps: SubagentStep[]): TurnGroup[] {
  const groups: TurnGroup[] = [];
  steps.forEach((step, index) => {
    const current = groups.at(-1);
    if (current && current.turn === step.turn) {
      current.steps.push(step);
    } else {
      groups.push({ turn: step.turn, first: index, steps: [step] });
    }
  });
  return groups;
}

/** A step that would draw nothing (a reply piece that is only whitespace). */
function isBlank(step: SubagentStep): boolean {
  return (step.kind === 'text' || step.kind === 'thinking') && step.text.trim() === '';
}

/**
 * A sub-agent's steps, turn by turn (docs/SUBAGENT_BUBBLES_PLAN.md, Phase 1):
 * reasoning behind the shared `ReasoningBlock`, reply text as markdown, and
 * the agent's own lines as notices.
 *
 * Turns are numbered by POSITION, not by their stored number: every model
 * call has its own number, a retried one included, so stored numbers can
 * skip. Steps before the first model call (turn 0) get no heading.
 *
 * Each step is memoised and keyed by its index. That is safe because steps are
 * only appended, or the last one extended; a dropped turn removes steps of the
 * newest turn only. Like everything under ChatMessageBubble/, nothing here
 * reads the chat context (tests/message-memo.test.mjs).
 */
export function SubagentStepList({ steps }: Props) {
  // Two-pass rendering, as in ChatMessageBubble: the server render and the
  // first client render show plain text, so hydration never mismatches.
  const [markdownReady, setMarkdownReady] = useState(false);
  useEffect(() => {
    setMarkdownReady(true);
  }, []);

  const groups = groupByTurn(steps);
  let position = 0;
  return (
    <div className="subagent-steps">
      {groups.map((group) => {
        if (group.steps.every(isBlank)) return null;
        const heading = group.turn > 0 ? `Turn ${(position += 1)}` : null;
        return (
          <section key={`${group.turn}:${group.first}`} className="subagent-steps-turn">
            {heading && <div className="subagent-steps-turn-heading">{heading}</div>}
            {group.steps.map((step, offset) => (
              <SubagentStepView
                key={group.first + offset}
                step={step}
                markdownReady={markdownReady}
              />
            ))}
          </section>
        );
      })}
    </div>
  );
}

interface StepProps {
  step: SubagentStep;
  markdownReady: boolean;
}

function StepView({ step, markdownReady }: StepProps) {
  switch (step.kind) {
    case 'thinking': {
      return step.text.trim() ? <ThinkingStep text={step.text} /> : null;
    }
    case 'text': {
      if (!step.text.trim()) return null;
      return markdownReady ? (
        <div className="subagent-steps-text">
          <MarkdownErrorBoundary>
            <MarkdownMessage source={step.text} />
          </MarkdownErrorBoundary>
        </div>
      ) : (
        <div className="subagent-steps-text subagent-steps-plain">{step.text}</div>
      );
    }
    case 'notice': {
      return (
        <div className={`subagent-steps-notice subagent-steps-notice-${step.tone}`}>
          {step.text}
        </div>
      );
    }
    case 'tool': {
      // Not produced yet (Phase 2 draws a proper card); a saved row from a
      // newer build still shows what it can.
      return (
        <div className="subagent-steps-notice subagent-steps-notice-info">
          {`🔧 ${step.name}${step.progress ? `\n${step.progress}` : ''}`}
        </div>
      );
    }
    default: {
      const unhandled: never = step;
      return unhandled;
    }
  }
}

const SubagentStepView = memo(StepView);

/** Reasoning, closed until the user opens it; each step remembers its own state. */
function ThinkingStep({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((previous) => !previous), []);
  return <ReasoningBlock text={text} open={open} onToggle={toggle} />;
}
