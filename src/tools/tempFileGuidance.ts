/**
 * tempFileGuidance.ts - the standing instruction that keeps scratch files out
 * of the places the user owns.
 *
 * Models create scratch files and tend to write them where the tools point by
 * default: the agent working directory (the user's home by default) or the
 * project. A stray file there shows up in `git status`, so the instruction
 * steers scratch output to the system temp directory.
 *
 * Advisory only: nothing here is enforced by the tooling. It is one constant so
 * the main and sub-agent prompts carry the same wording and cannot drift. It
 * names environment variables rather than a resolved temp path, so the prompt
 * stays byte-stable across hosts (see tests/prompt-cache-stability.test.mjs).
 */

/**
 * The instruction, verbatim, as a SINGLE paragraph.
 *
 * Keep it a single paragraph and keep it byte-stable: it is a static constant
 * and is interpolated into both prompts unchanged. The test script
 * `tests/temp-file-guidance.test.mjs` pins the exact bytes with a SHA-256
 * digest, so any edit to this string has to be a DELIBERATE one.
 */
export const TEMP_FILE_GUIDANCE =
  "Scratch files: put anything temporary you create — intermediate output, logs you only need for this task — in the operating system's temporary directory, never in the agent working directory or the user's project; stray files there pollute their git status. On Linux/macOS that is `$TMPDIR`, or `/tmp` when it is unset; on Windows it is `$env:TEMP` (PowerShell) or `%TEMP%` (cmd). Create one uniquely-named subdirectory inside it (write_file can create it — no shell command needed) and write everything there, using absolute paths. A file the project must keep — anything you will reference, import or commit, or the user asked for — stays put, even if you generated it. Never write into, move or delete Locopilot's own command-output files. If you leave anything in the temporary directory, give the user its absolute path and say it may be cleaned up.";
