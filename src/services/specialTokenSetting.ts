/**
 * Whether special model tokens (`<|endoftext|>`, `<|channel|>`, … — the list
 * in `textUtils.ts`) are stripped from model and tool text: `config.json`'s
 * `stripSpecialTokens`, set from the Settings dialog. Defaults to ON, the
 * behaviour before the setting existed.
 *
 * What the setting covers: streamed chunks (main chat and sub-agents) and
 * every message that goes through `sanitizeChatMessage` (the turn's history,
 * what is saved to and read back from the database, sub-agent histories).
 * What it does NOT cover, on purpose:
 *   - the token counter (`tokenizer.ts`) always strips: tiktoken refuses to
 *     encode text that contains its own special tokens, so counting must
 *     never see them;
 *   - the whole-reply emptiness check (`hasMeaningfulAssistantContent`)
 *     always strips: it only reads the text, it never changes it.
 *
 * READ SYNCHRONOUSLY, with a short cache. The database save and load run
 * inside synchronous SQLite code that cannot await the async config reader,
 * and a small file read every couple of seconds costs nothing. Any failure to
 * read or parse the file means ON, the safe default. `PUT /api/config` clears
 * the cache so a change applies at once. Server-only (it reads the disk).
 */
import { readFileSync } from 'node:fs';

import { CONFIG_PATH } from '@/services/paths';

/** How long a read of the setting is reused. */
export const SPECIAL_TOKEN_SETTING_TTL_MS = 2000;

let cached: { value: boolean; at: number } | null = null;

/** The setting as `config.json` holds it; ON unless it is exactly `false`. */
export function readSpecialTokenSetting(path: string = CONFIG_PATH): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return (parsed as { stripSpecialTokens?: unknown }).stripSpecialTokens !== false;
    }
    return true;
  } catch {
    return true;
  }
}

/** Whether special tokens are stripped right now (cached for a moment). */
export function isSpecialTokenStrippingEnabled(
  options: { path?: string; now?: number } = {}
): boolean {
  const now = options.now ?? Date.now();
  if (cached && now - cached.at < SPECIAL_TOKEN_SETTING_TTL_MS) {
    return cached.value;
  }
  const value = readSpecialTokenSetting(options.path);
  cached = { value, at: now };
  return value;
}

/** Forget the cached read (after a config save, and in tests). */
export function clearSpecialTokenSettingCache(): void {
  cached = null;
}
