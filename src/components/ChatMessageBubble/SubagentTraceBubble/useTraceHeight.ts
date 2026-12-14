'use client';
import { useCallback, useEffect, useState } from 'react';

import { parseStoredTraceHeight, TRACE_HEIGHT_STORAGE_KEY } from '@/app/lib/subagentTraceBox';

/** Sent on `window` when one trace saves a height, so every open trace follows. */
const TRACE_HEIGHT_CHANGED_EVENT = 'locopilot:subagent-trace-height';

function readStoredHeight(): number | null {
  try {
    return parseStoredTraceHeight(globalThis.localStorage.getItem(TRACE_HEIGHT_STORAGE_KEY));
  } catch {
    // Storage can be blocked (private windows, policies): use the default.
    return null;
  }
}

function writeStoredHeight(height: number | null): void {
  try {
    if (height === null) globalThis.localStorage.removeItem(TRACE_HEIGHT_STORAGE_KEY);
    else globalThis.localStorage.setItem(TRACE_HEIGHT_STORAGE_KEY, String(height));
  } catch {
    // Not saved: the height still applies until the page is reloaded.
  }
  globalThis.dispatchEvent(new Event(TRACE_HEIGHT_CHANGED_EVENT));
}

/**
 * The trace box's height, chosen once for every trace (decision D4). Null
 * means the stylesheet's default. Read after mounting, so the server render
 * and the first client render agree; a change in one trace (or another tab)
 * reaches every trace on the page.
 */
export function useTraceHeight() {
  const [height, setHeight] = useState<number | null>(null);

  useEffect(() => {
    const sync = () => setHeight(readStoredHeight());
    sync();
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === TRACE_HEIGHT_STORAGE_KEY) sync();
    };
    globalThis.addEventListener(TRACE_HEIGHT_CHANGED_EVENT, sync);
    globalThis.addEventListener('storage', onStorage);
    return () => {
      globalThis.removeEventListener(TRACE_HEIGHT_CHANGED_EVENT, sync);
      globalThis.removeEventListener('storage', onStorage);
    };
  }, []);

  /** Saves a height (or null for the default) and tells every trace. */
  const commit = useCallback((next: number | null) => {
    setHeight(next);
    writeStoredHeight(next);
  }, []);

  return { height, setHeight, commit };
}
