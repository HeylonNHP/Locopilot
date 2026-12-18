import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { STAT_TIMEOUT_MS } from '@/constants';

/**
 * Checks that the folder a command is about to run in exists, and explains
 * the problem to the model when it does not.
 *
 * WHY: Node reports a missing `cwd` as `spawn <shell> ENOENT`, the same error
 * it uses for a missing program. A model reads that as "the terminal is
 * broken" and retries it for hours (one production conversation made 228
 * such calls). The shell was fine; the FOLDER was gone. So the check runs
 * BEFORE anything is spawned, and the model is told the real reason and what
 * to do about it.
 *
 * The folder is never replaced behind the model's back: running a relative
 * command (`git clean`, `rm -rf bin`) in a different folder than the model
 * believes it is in is worse than refusing. The nearest existing folder is
 * offered as a suggestion only.
 *
 * Platform rules are injectable so the Linux and Windows behaviour can both
 * be tested from either machine. On Linux a path such as `/c/git/x` is an
 * ordinary path and is never rewritten or "corrected".
 */

/** Where the folder came from: the model named it, or the harness carried it over. */
export type WorkingDirectorySource = 'argument' | 'saved';

export type WorkingDirectoryProblem = {
  kind: 'missing' | 'not-a-folder' | 'unreadable' | 'timed-out';
  /** The absolute path that was checked. */
  directory: string;
  source: WorkingDirectorySource;
  /** The `cwd` text the model wrote, for `source === 'argument'`. */
  rawArgument?: string;
  /** A folder that exists and is probably what the model meant (Windows only). */
  likelyPath?: string;
  /** The home folder a leading `~` in the argument stands for, when that folder exists. */
  tildeHint?: string;
  /** The nearest existing parent folder, never a filesystem root. */
  nearestExisting?: string;
  /** The errno code (`EACCES`, ...) for `kind === 'unreadable'`. */
  errno?: string;
  /** The system's message for `kind === 'unreadable'`. */
  detail?: string;
  /** How long the check waited, for `kind === 'timed-out'`. */
  afterMs?: number;
};

/** What a probe of one path found. Only ENOENT/ENOTDIR mean "missing". */
export type DirectoryProbe =
  | { kind: 'folder' }
  | { kind: 'file' }
  | { kind: 'missing' }
  | { kind: 'unreadable'; code: string; message?: string }
  | { kind: 'timeout'; afterMs: number };

export interface WorkingDirectoryDeps {
  platform: NodeJS.Platform;
  /** What is at this path? Must settle; the default bounds a hung stat. */
  probe: (candidate: string, deadline: Deadline) => Promise<DirectoryProbe>;
  /** The home folder `~` stands for. */
  homeDir: () => string;
  /** Timer seams for tests. */
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  timeoutMs: number;
}

/** One deadline shared by every probe of a check, so a dead mount costs one timeout. */
export interface Deadline {
  /** Resolves once with the timeout probe when time is up. */
  expired: Promise<DirectoryProbe>;
  cancel: () => void;
}

const MISSING_CODES = new Set(['ENOENT', 'ENOTDIR']);

function createDeadline(deps: WorkingDirectoryDeps): Deadline {
  let handle: unknown;
  const expired = new Promise<DirectoryProbe>((resolve) => {
    handle = deps.setTimer(
      () => resolve({ kind: 'timeout', afterMs: deps.timeoutMs }),
      deps.timeoutMs
    );
    (handle as { unref?: () => void } | undefined)?.unref?.();
  });
  return { expired, cancel: () => deps.clearTimer(handle) };
}

/** Maps a thrown stat error to a probe. */
function probeFromError(err: unknown): DirectoryProbe {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && MISSING_CODES.has(code)) return { kind: 'missing' };
  return {
    kind: 'unreadable',
    code: typeof code === 'string' ? code : 'UNKNOWN',
    ...(err instanceof Error ? { message: err.message } : {}),
  };
}

async function statProbe(candidate: string, deadline: Deadline): Promise<DirectoryProbe> {
  const stat = fsPromises
    .stat(candidate)
    .then<DirectoryProbe>((info) => ({ kind: info.isDirectory() ? 'folder' : 'file' }))
    .catch(probeFromError);
  // A hung stat can never be cancelled; it must not become an unhandled rejection later.
  stat.catch(() => {});
  return Promise.race([stat, deadline.expired]);
}

const defaultDeps: WorkingDirectoryDeps = {
  platform: process.platform,
  probe: statProbe,
  homeDir: () => os.homedir(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  timeoutMs: STAT_TIMEOUT_MS,
};

/** `/c/git/x` or `/c` (a Git Bash / MSYS drive path) → `C:\git\x`. Windows only. */
export function msysPathToWindows(raw: string): string | null {
  const match = /^\/([A-Za-z])(?:\/(.*))?$/.exec(raw.trim());
  if (!match) return null;
  const rest = (match[2] ?? '').replaceAll('/', '\\');
  return `${match[1]!.toUpperCase()}:\\${rest}`;
}

/**
 * The nearest parent that exists. A filesystem root is never returned: a
 * suggestion to work in `C:\` or `/` invites a mistake, and no model that
 * lost its project folder should be nudged there. The climb stops, with no
 * suggestion, at a parent that cannot be read or does not answer: nothing is
 * known about what is above it.
 */
export async function nearestExistingParent(
  directory: string,
  deps: WorkingDirectoryDeps,
  deadline?: Deadline
): Promise<string | undefined> {
  const shared = deadline ?? createDeadline(deps);
  try {
    const flavour = deps.platform === 'win32' ? path.win32 : path.posix;
    let current = directory;
    for (;;) {
      const parent = flavour.dirname(current);
      if (parent === current) return undefined;
      if (parent === flavour.parse(parent).root) return undefined;
      const found = await deps.probe(parent, shared);
      if (found.kind === 'folder') return parent;
      if (found.kind === 'unreadable' || found.kind === 'timeout') return undefined;
      current = parent;
    }
  } finally {
    if (!deadline) shared.cancel();
  }
}

const TILDE_PREFIX = /^~(?:[/\\]|$)/;

/** The home folder a leading `~` stands for, when that folder exists. */
async function tildeCandidate(
  raw: string,
  deps: WorkingDirectoryDeps,
  deadline: Deadline
): Promise<string | undefined> {
  if (!TILDE_PREFIX.test(raw.trim())) return undefined;
  const home = deps.homeDir();
  if (!home) return undefined;
  const rest = raw
    .trim()
    .slice(1)
    .replace(/^[/\\]+/, '');
  const flavour = deps.platform === 'win32' ? path.win32 : path.posix;
  const candidate = rest ? flavour.join(home, rest) : home;
  const found = await deps.probe(candidate, deadline);
  return found.kind === 'folder' ? candidate : undefined;
}

/** Returns nothing when the folder is usable, otherwise the problem to report. */
export async function checkWorkingDirectory(
  directory: string,
  source: WorkingDirectorySource,
  rawArgument?: string,
  deps: WorkingDirectoryDeps = defaultDeps
): Promise<WorkingDirectoryProblem | undefined> {
  const deadline = createDeadline(deps);
  try {
    const found = await deps.probe(directory, deadline);
    if (found.kind === 'folder') return undefined;

    const base = {
      directory,
      source,
      ...(rawArgument === undefined ? {} : { rawArgument }),
    };
    if (found.kind === 'unreadable') {
      return {
        ...base,
        kind: 'unreadable',
        errno: found.code,
        ...(found.message ? { detail: found.message } : {}),
      };
    }
    if (found.kind === 'timeout') return { ...base, kind: 'timed-out', afterMs: found.afterMs };

    const problem: WorkingDirectoryProblem = {
      ...base,
      kind: found.kind === 'file' ? 'not-a-folder' : 'missing',
    };
    if (problem.kind === 'missing' && source === 'argument' && rawArgument !== undefined) {
      const tilde = await tildeCandidate(rawArgument, deps, deadline);
      if (tilde) problem.tildeHint = tilde;
    }
    if (deps.platform === 'win32' && source === 'argument' && rawArgument !== undefined) {
      const converted = msysPathToWindows(rawArgument);
      const convertedProbe = converted ? await deps.probe(converted, deadline) : undefined;
      if (converted && convertedProbe?.kind === 'folder') problem.likelyPath = converted;
    }
    const nearest = await nearestExistingParent(directory, deps, deadline);
    if (nearest) problem.nearestExisting = nearest;
    return problem;
  } finally {
    deadline.cancel();
  }
}

const NOT_STARTED = 'The shell itself is fine; nothing was started.';

/** The text the model reads. One shape for both sources. */
export function formatWorkingDirectoryProblem(problem: WorkingDirectoryProblem): string {
  const where =
    problem.source === 'argument'
      ? `Your \`cwd\` argument "${problem.rawArgument ?? ''}" resolved to that path.`
      : "It is this conversation's current working directory.";

  if (problem.kind === 'unreadable' || problem.kind === 'timed-out') {
    const why =
      problem.kind === 'unreadable'
        ? `could not be checked (${problem.errno ?? 'unknown error'}${problem.detail ? `: ${problem.detail}` : ''}).`
        : `did not answer within ${Math.round((problem.afterMs ?? 0) / 1000)} seconds, so it could not be checked.`;
    return [
      `Command not run: the working directory \`${problem.directory}\` ${why}`,
      where,
      'It may still exist; the check was refused rather than guessed, and the command was not run in another folder.',
      NOT_STARTED,
      'Either run the command again with `cwd` set to a folder that is accessible, or tell the user ' +
        'that this folder cannot be reached.',
    ].join('\n');
  }

  const what =
    problem.kind === 'not-a-folder'
      ? `the working directory \`${problem.directory}\` is a file, not a folder.`
      : `the working directory \`${problem.directory}\` does not exist.`;
  const lines = [`Command not run: ${what}`];

  if (problem.source === 'argument') {
    lines.push(where);
  } else {
    lines.push(
      "It is this conversation's current working directory, and it has since been deleted or moved."
    );
  }
  lines.push(NOT_STARTED);

  if (problem.tildeHint) {
    lines.push(
      `\`~\` is not expanded in \`cwd\`. Did you mean \`${problem.tildeHint}\`? That folder exists.`
    );
  }
  if (problem.likelyPath) {
    lines.push(`Did you mean \`${problem.likelyPath}\`? That folder exists.`);
  } else if (problem.nearestExisting) {
    lines.push(`The nearest folder that still exists is \`${problem.nearestExisting}\`.`);
  }

  lines.push(
    'Either run the command again with `cwd` set to a folder that exists, or, if your task ' +
      'depended on files in the missing folder, tell the user that folder is gone instead of ' +
      'working around it.'
  );
  return lines.join('\n');
}
