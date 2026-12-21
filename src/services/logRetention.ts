/**
 * The vocabulary of the `logRetentionDays` setting: how many days of debug-log
 * files are kept. No imports, so the Settings window and the server share it.
 */

export const DEFAULT_LOG_RETENTION_DAYS = 30;
/** Ten years; `0` already means "keep forever". */
export const MAX_LOG_RETENTION_DAYS = 3650;

/** A whole number of days from 0 (keep forever) to the maximum. */
export function isLogRetentionDays(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_LOG_RETENTION_DAYS
  );
}

/** The Settings field's text as a number of days, or `null` when it is not one. */
export function parseLogRetentionInput(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return isLogRetentionDays(value) ? value : null;
}
