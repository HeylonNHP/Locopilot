'use client';
import React from 'react';

import type { PruneMark } from '@/types/contextPruning';

import { describePruneMark } from '@/services/pruneLabel';

import './PrunedBadge.scss';

/** A muted line under or above a bubble whose content the model no longer gets. */
export function PrunedBadge({ mark }: { mark: PruneMark }) {
  const label = describePruneMark(mark);
  if (label === null) return null;
  return (
    <div className="bubble-pruned-badge" title="Still saved and shown here; not sent to the model.">
      {label}
    </div>
  );
}
