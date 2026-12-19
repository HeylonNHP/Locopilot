/**
 * The words for a removal mark, shared by the bubble badge and `/dump`.
 * Import-free apart from types, so the page can use it.
 */

import type { PrunablePart, PruneMark, PruneSource } from '@/types/contextPruning';

const PART_NAMES: Readonly<Record<PrunablePart, string>> = {
  result: 'tool result',
  arguments: 'tool call arguments',
  text: 'reply text',
  thinking: 'thinking',
};

const SOURCE_NAMES: Readonly<Record<PruneSource, string>> = {
  model: 'by the model',
  auto: 'automatically',
};

/** `Removed from model context: thinking (by the model)`, or `null` with no mark. */
export function describePruneMark(mark: PruneMark | undefined): string | null {
  const parts = (Object.keys(PART_NAMES) as PrunablePart[]).flatMap((part) => {
    const source = mark?.parts[part];
    return source ? [`${PART_NAMES[part]} (${SOURCE_NAMES[source]})`] : [];
  });
  return parts.length > 0 ? `Removed from model context: ${parts.join(', ')}` : null;
}
