'use client';
import dynamic from 'next/dynamic';
import React, { memo, useCallback, useEffect, useState } from 'react';

import type { SubagentStep } from '@/services/adapters/llmAdapter';

import { summariseTurn } from '@/app/lib/subagentTurnSummary';
import { CopyMarkdownButton } from '@/components/ChatMessageBubble/CopyMarkdownButton';
import { MarkdownErrorBoundary } from '@/components/ChatMessageBubble/MarkdownErrorBoundary';
import { ReasoningBlock } from '@/components/ChatMessageBubble/ReasoningBlock';

import { SubagentToolCard } from './SubagentToolCard';

import './SubagentStepList.scss';

const MarkdownMessage = dynamic(() => import('@/components/MarkdownMessage'), {
  ssr: false,
  loading: () => null,
});

interface Props {
  steps: SubagentStep[];
  /** True while the call runs; a saved card with no result was interrupted. */
  live: boolean;
  /**
   * The turn whose text is the agent's final report (Phase 3). Absent while
   * the agent runs, and for an agent that was stopped or returned no text.
   */
  finalTurn?: number | undefined;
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

/** The text of the final report: the reply pieces of its turn, joined. */
function reportTextOf(group: TurnGroup | undefined): string {
  if (!group) return '';
  return group.steps
    .map((step) => (step.kind === 'text' ? step.text : ''))
    .join('')
    .trim();
}

/**
 * A sub-agent's steps, turn by turn (docs/SUBAGENT_BUBBLES_PLAN.md, Phase 1):
 * reasoning behind the shared `ReasoningBlock`, reply text as markdown, the
 * agent's own lines as notices, and each tool it ran as a card (Phase 2).
 *
 * Turns are numbered by POSITION, not by their stored number: every model
 * call has its own number, a retried one included, so stored numbers can
 * skip. Steps before the first model call (turn 0) get no heading.
 *
 * Each step is memoised and keyed by its index. That is safe because steps are
 * only appended, or the last one extended; a dropped turn removes steps of the
 * newest turn only. Like everything under ChatMessageBubble/, nothing here
 * reads the chat context (tests/message-memo.test.mjs).
 *
 * Once the agent has a final report (Phase 3), every turn folds to one
 * summary line that opens on a click, and the report's text is drawn last,
 * highlighted and open, with a copy button. The report's own turn keeps its
 * other steps (reasoning, tool cards, notices) behind its fold.
 */
export function SubagentStepList({ steps, live, finalTurn }: Props) {
  // Two-pass rendering, as in ChatMessageBubble: the server render and the
  // first client render show plain text, so hydration never mismatches.
  const [markdownReady, setMarkdownReady] = useState(false);
  useEffect(() => {
    setMarkdownReady(true);
  }, []);

  const groups = groupByTurn(steps);
  // The report's turn: the LAST group with that number (a re-issued turn has
  // its own number, so in practice there is one).
  const reportGroup =
    finalTurn === undefined ? undefined : groups.findLast((g) => g.turn === finalTurn);
  const report = reportTextOf(reportGroup);
  // No text found for the mark (it should not happen): draw the trace unfolded.
  const folding = report !== '';

  let position = 0;
  return (
    <div className="subagent-steps">
      {groups.map((group) => {
        if (group.steps.every(isBlank)) return null;
        const label = group.turn > 0 ? `Turn ${(position += 1)}` : 'Before the first turn';
        const key = `${group.turn}:${group.first}`;
        if (folding) {
          // The report's text is drawn below, so its turn folds without it.
          const rest =
            group === reportGroup
              ? group.steps.filter((step) => step.kind !== 'text')
              : group.steps;
          if (rest.every(isBlank)) return null;
          return (
            <FoldedTurn
              key={key}
              label={label}
              steps={rest}
              first={group.first}
              markdownReady={markdownReady}
              live={live}
            />
          );
        }
        return (
          <section key={key} className="subagent-steps-turn">
            {group.turn > 0 && <div className="subagent-steps-turn-heading">{label}</div>}
            <TurnSteps
              steps={group.steps}
              first={group.first}
              markdownReady={markdownReady}
              live={live}
            />
          </section>
        );
      })}
      {folding && <FinalReport text={report} markdownReady={markdownReady} />}
    </div>
  );
}

interface TurnStepsProps {
  steps: SubagentStep[];
  /** Where the first of these steps sits in the whole list (the memo key). */
  first: number;
  markdownReady: boolean;
  live: boolean;
}

function TurnSteps({ steps, first, markdownReady, live }: TurnStepsProps) {
  return (
    <>
      {steps.map((step, offset) => (
        <SubagentStepView
          key={first + offset}
          step={step}
          markdownReady={markdownReady}
          live={live}
        />
      ))}
    </>
  );
}

/**
 * A finished turn, folded to one line that says what it holds. Closed until
 * the user opens it; each turn remembers its own state. A closed turn draws
 * none of its steps, which is what keeps a long sweep cheap to draw.
 */
function FoldedTurn({ label, ...rest }: TurnStepsProps & { label: string }) {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((previous) => !previous), []);
  return (
    <section className="subagent-steps-turn subagent-steps-turn-folded">
      <button type="button" className="subagent-steps-fold" onClick={toggle} aria-expanded={open}>
        <span aria-hidden="true">{open ? '▼' : '▶'}</span> {label} · {summariseTurn(rest.steps)}
      </button>
      {open && <TurnSteps {...rest} />}
    </section>
  );
}

/** The agent's answer: highlighted, always open, with a copy button. */
function FinalReport({ text, markdownReady }: { text: string; markdownReady: boolean }) {
  return (
    <section className="subagent-steps-final" aria-label="Final report">
      <div className="subagent-steps-final-heading">
        <span>Final report</span>
        <CopyMarkdownButton content={text} />
      </div>
      {markdownReady ? (
        <div className="subagent-steps-text">
          <MarkdownErrorBoundary>
            <MarkdownMessage source={text} />
          </MarkdownErrorBoundary>
        </div>
      ) : (
        <div className="subagent-steps-text subagent-steps-plain">{text}</div>
      )}
    </section>
  );
}

interface StepProps {
  step: SubagentStep;
  markdownReady: boolean;
  live: boolean;
}

function StepView({ step, markdownReady, live }: StepProps) {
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
      return <SubagentToolCard step={step} live={live} />;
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
