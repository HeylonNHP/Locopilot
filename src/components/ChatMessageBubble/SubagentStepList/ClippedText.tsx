'use client';
import React, { useCallback, useState } from 'react';

import { type ClipEnd, clipText, describeClip, showAllLabel } from '@/app/lib/clipText';

interface Props {
  text: string;
  /** How many characters are shown before "Show all". */
  limit: number;
  /** Which end is shown when the text is cut. */
  keep: ClipEnd;
  className?: string;
}

/**
 * Long text, shown in part until the user asks for all of it. The full text
 * is always here (it is saved in the trace); the cut only decides what is
 * drawn, and it says what it left out. Each instance remembers its own state.
 */
export function ClippedText({ text, limit, keep, className }: Props) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((previous) => !previous), []);
  const view = clipText(text, limit, keep);
  const cut = view.hiddenChars > 0;
  const classes = ['subagent-clip-text', className].filter(Boolean).join(' ');

  const control = cut ? (
    <div className="subagent-clip-control">
      {!expanded && <span className="subagent-clip-note">{describeClip(view, keep)}</span>}
      <button type="button" className="subagent-clip-button" onClick={toggle}>
        {expanded ? 'Show less' : showAllLabel(view)}
      </button>
    </div>
  ) : null;

  // Progress keeps its END, so the note sits above the text: the hidden part
  // is the older part, before what is shown.
  return (
    <div className="subagent-clip">
      {keep === 'end' && control}
      <pre className={classes}>{expanded ? text : view.shown}</pre>
      {keep === 'start' && control}
    </div>
  );
}
