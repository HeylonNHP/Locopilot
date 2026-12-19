/**
 * The one validator of a saved or posted `ChatMessage.pruned` value, shared by
 * the request guard, the sanitiser and the database load.
 */

import type { PrunablePart, PruneMark, PruneSource } from '@/types/contextPruning';

// A `Record`, so the type check fails when a part is added and not listed here.
const PARTS: Record<PrunablePart, true> = {
  result: true,
  arguments: true,
  text: true,
  thinking: true,
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when `value` is an object of known parts, each removed by 'model' or 'auto'. */
export function isPruneMark(value: unknown): value is PruneMark {
  if (!isObject(value) || !isObject(value.parts)) return false;
  return Object.entries(value.parts).every(
    ([part, source]) => Object.hasOwn(PARTS, part) && (source === 'model' || source === 'auto')
  );
}

/** A copy of a valid mark that removes something; `undefined` for anything else. */
export function normalisePruneMark(value: unknown): PruneMark | undefined {
  if (!isPruneMark(value) || Object.keys(value.parts).length === 0) return undefined;
  return { parts: { ...(value.parts as Partial<Record<PrunablePart, PruneSource>>) } };
}
