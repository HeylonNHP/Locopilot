import { statSync } from 'node:fs';
import path from 'node:path';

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
  kind: 'missing' | 'not-a-folder';
  /** The absolute path that was checked. */
  directory: string;
  source: WorkingDirectorySource;
  /** The `cwd` text the model wrote, for `source === 'argument'`. */
  rawArgument?: string;
  /** A folder that exists and is probably what the model meant (Windows only). */
  likelyPath?: string;
  /** The nearest existing parent folder, never a filesystem root. */
  nearestExisting?: string;
};

export type DirectoryKind = 'folder' | 'file' | 'missing';

export interface WorkingDirectoryDeps {
  platform: NodeJS.Platform;
  /** What is at this path? */
  kindOf: (candidate: string) => DirectoryKind;
}

const defaultDeps: WorkingDirectoryDeps = {
  platform: process.platform,
  kindOf(candidate) {
    try {
      return statSync(candidate).isDirectory() ? 'folder' : 'file';
    } catch {
      return 'missing';
    }
  },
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
 * lost its project folder should be nudged there.
 */
export function nearestExistingParent(
  directory: string,
  deps: WorkingDirectoryDeps
): string | undefined {
  const flavour = deps.platform === 'win32' ? path.win32 : path.posix;
  let current = directory;
  for (;;) {
    const parent = flavour.dirname(current);
    if (parent === current) return undefined;
    if (parent === flavour.parse(parent).root) return undefined;
    if (deps.kindOf(parent) === 'folder') return parent;
    current = parent;
  }
}

/** Returns nothing when the folder is usable, otherwise the problem to report. */
export function checkWorkingDirectory(
  directory: string,
  source: WorkingDirectorySource,
  rawArgument?: string,
  deps: WorkingDirectoryDeps = defaultDeps
): WorkingDirectoryProblem | undefined {
  const kind = deps.kindOf(directory);
  if (kind === 'folder') return undefined;

  const problem: WorkingDirectoryProblem = {
    kind: kind === 'file' ? 'not-a-folder' : 'missing',
    directory,
    source,
    ...(rawArgument === undefined ? {} : { rawArgument }),
  };

  if (deps.platform === 'win32' && source === 'argument' && rawArgument !== undefined) {
    const converted = msysPathToWindows(rawArgument);
    if (converted && deps.kindOf(converted) === 'folder') problem.likelyPath = converted;
  }
  const nearest = nearestExistingParent(directory, deps);
  if (nearest) problem.nearestExisting = nearest;
  return problem;
}

/** The text the model reads. One shape for both sources. */
export function formatWorkingDirectoryProblem(problem: WorkingDirectoryProblem): string {
  const what =
    problem.kind === 'not-a-folder'
      ? `the working directory \`${problem.directory}\` is a file, not a folder.`
      : `the working directory \`${problem.directory}\` does not exist.`;
  const lines = [`Command not run: ${what}`];

  if (problem.source === 'argument') {
    lines.push(`Your \`cwd\` argument "${problem.rawArgument ?? ''}" resolved to that path.`);
  } else {
    lines.push(
      "It is this conversation's current working directory, and it has since been deleted or moved."
    );
  }
  lines.push('The shell itself is fine; nothing was started.');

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
