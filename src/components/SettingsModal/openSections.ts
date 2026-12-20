'use client';

import { useSyncExternalStore } from 'react';

/**
 * Remembered open/closed state of the Settings sections.
 *
 * Same shape of solution as `ModelSelector/collapsedProviders.ts` (an external
 * store, so view state never goes through chatStore, whose every dispatch
 * re-renders the app), with one difference: sections have DIFFERENT defaults
 * (Providers and Models start open, the rest closed), so the store records
 * only what the user CHANGED — `{ [sectionId]: boolean }`, true = open — and a
 * section with no entry follows its own default.
 */

export const OPEN_SECTIONS_STORAGE_KEY = 'locopilot.settings.openSections';

export type OpenSections = Readonly<Record<string, boolean>>;

const EMPTY: OpenSections = Object.freeze({});

type Listener = () => void;

let cached: OpenSections = EMPTY;
let loaded = false;
const listeners = new Set<Listener>();

/**
 * Parse a stored payload. A stale, hand-edited or corrupt value never breaks
 * Settings: anything that is not an object is ignored, and so is any entry
 * whose value is not a boolean.
 */
export function parseOpenSections(raw: string | null): OpenSections {
  if (!raw) return EMPTY;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY;
    const out: Record<string, boolean> = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof value === 'boolean') out[id] = value;
    }
    return out;
  } catch {
    return EMPTY;
  }
}

function ensureLoaded(): void {
  if (loaded || typeof globalThis.window === 'undefined') return;
  loaded = true;
  try {
    cached = parseOpenSections(globalThis.localStorage.getItem(OPEN_SECTIONS_STORAGE_KEY));
  } catch {
    // Storage unavailable: keep the defaults.
  }
}

function persist(): void {
  if (typeof globalThis.window === 'undefined') return;
  try {
    globalThis.localStorage.setItem(OPEN_SECTIONS_STORAGE_KEY, JSON.stringify(cached));
  } catch {
    // Private browsing or quota: the choice lasts for this page load only.
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: Listener): () => void {
  ensureLoaded();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): OpenSections {
  ensureLoaded();
  return cached;
}

function getServerSnapshot(): OpenSections {
  return EMPTY;
}

/** Remember that the user opened (`true`) or closed (`false`) a section. */
export function setSectionOpen(id: string, open: boolean): void {
  ensureLoaded();
  if (cached[id] === open) return;
  cached = { ...cached, [id]: open };
  persist();
  emit();
}

/** Reactive map of the sections the user has opened or closed. */
export function useOpenSections(): OpenSections {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/** Forget everything (tests). */
export function resetOpenSectionsForTests(): void {
  cached = EMPTY;
  loaded = false;
  listeners.clear();
}
