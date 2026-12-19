import { NEW_SESSION_KEY } from '@/app/lib/streamKey';

import type { SlashCommandContext } from './types';

/** True while the conversation on screen is being compacted. */
export function isVisibleSessionCompacting({
  compactingSessionsRef,
  refs,
}: SlashCommandContext): boolean {
  return compactingSessionsRef.current.has(refs.sessionIdRef.current ?? NEW_SESSION_KEY);
}

/** True when the conversation on screen has a model selected. */
export function hasSelectedModel({ refs }: SlashCommandContext): boolean {
  return refs.modelRef.current.trim().length > 0;
}

/** POSTs a JSON body. */
export function postJson(url: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

/**
 * The server's `{ error }` text for a failed response, else its raw body,
 * else `HTTP <status>`. Never empty.
 */
export async function readErrorMessage(response: Response): Promise<string> {
  const responseText = await response.text().catch(() => '');

  try {
    const parsed = JSON.parse(responseText) as { error?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) {
      return parsed.error;
    }
  } catch {
    // Ignore JSON parse failures and fall back to the raw response body.
  }

  return responseText.trim().length > 0 ? responseText.trim() : `HTTP ${response.status}`;
}

/**
 * For a command that works on the client's copy of the history: false, with a
 * notice, while that copy was released and has not been reloaded.
 */
export function requireLoadedTranscript({ addSystem, refs }: SlashCommandContext): boolean {
  if (!refs.transcriptReleasedRef.current) return true;
  addSystem('This conversation has not loaded yet. Open it again from the sidebar, then retry.');
  return false;
}
