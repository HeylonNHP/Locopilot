/**
 * The debug log on disk: one file per LOCAL calendar day,
 * `logs/locopilot-debug-YYYY-MM-DD.log`, and the deletion of files older than
 * `config.json`'s `logRetentionDays`. Server-only.
 *
 * Only files with exactly that name shape are ever deleted: the old single
 * `locopilot-debug.log` and `logs/debug-dumps/` are left alone.
 */
import { readdirSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';

import { DEFAULT_LOG_RETENTION_DAYS, isLogRetentionDays } from '@/services/logRetention';
import { CONFIG_PATH } from '@/services/paths';

export const LOG_DIR = path.join(process.cwd(), 'logs');

const DAILY_LOG_NAME = /^locopilot-debug-(\d{4}-\d{2}-\d{2})\.log$/;

/** `YYYY-MM-DD` in local time. */
export function localDay(date: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

export function dailyLogName(date: Date): string {
  return `locopilot-debug-${localDay(date)}.log`;
}

/**
 * The retention in force. A missing file or key means the default. A file that
 * cannot be read or parsed, or a value that is not valid, means `0` (keep
 * forever): nothing is deleted on a setting that could not be understood.
 */
export function readLogRetentionDays(configPath: string = CONFIG_PATH): number {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
    const value = (parsed as { logRetentionDays?: unknown }).logRetentionDays;
    if (value === undefined) return DEFAULT_LOG_RETENTION_DAYS;
    return isLogRetentionDays(value) ? value : 0;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? DEFAULT_LOG_RETENTION_DAYS : 0;
  }
}

/**
 * Delete the daily files older than the newest `days` calendar days (today
 * included). `0` deletes nothing. Never throws: logging must not break a turn.
 * Returns the names deleted.
 */
export function purgeExpiredLogs(
  options: { dir?: string; days?: number; now?: Date } = {}
): string[] {
  const dir = options.dir ?? LOG_DIR;
  const days = options.days ?? readLogRetentionDays();
  if (days <= 0) return [];
  const oldestKept = new Date(options.now ?? new Date());
  oldestKept.setDate(oldestKept.getDate() - (days - 1));
  const cutoff = localDay(oldestKept);

  const deleted: string[] = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const day = DAILY_LOG_NAME.exec(entry.name)?.[1];
      if (!entry.isFile() || day === undefined || day >= cutoff) continue;
      try {
        unlinkSync(path.join(dir, entry.name));
        deleted.push(entry.name);
      } catch (err) {
        console.warn(`[logFiles] Could not delete ${entry.name}:`, (err as Error).message);
      }
    }
  } catch (err) {
    console.warn('[logFiles] Could not list the log folder:', (err as Error).message);
  }
  return deleted;
}

/** A log stream that pino writes lines to. */
export interface LogStream {
  write(line: string): void;
  end(): void;
}

/**
 * A stream that writes to today's file: at the first line of a new day it ends
 * the old stream (which flushes it), opens the new file and purges.
 */
export function createDailyLogStream(options: {
  open: (file: string) => LogStream;
  dir?: string;
  now?: () => Date;
  purge?: () => void;
}): { write(line: string): void } {
  const dir = options.dir ?? LOG_DIR;
  const now = options.now ?? (() => new Date());
  const purge = options.purge ?? (() => void purgeExpiredLogs({ dir, now: now() }));
  let day = '';
  let stream: LogStream | undefined;

  return {
    write(line: string) {
      const date = now();
      const today = localDay(date);
      if (stream === undefined || today !== day) {
        const next = options.open(path.join(dir, dailyLogName(date)));
        stream?.end();
        stream = next;
        day = today;
        purge();
      }
      stream.write(line);
    },
  };
}
