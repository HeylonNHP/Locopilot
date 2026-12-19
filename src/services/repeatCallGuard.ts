/**
 * Stops a sub-agent from asking for the same thing over and over, without
 * stopping it from asking again once the answer may be different.
 *
 * A call is refused only when the identical call (same tool, same arguments)
 * was made and nothing since could have changed its result. A call that FAILED
 * may be tried again, up to {@link MAX_IDENTICAL_FAILED_ATTEMPTS} runs in all.
 */

import { MAX_IDENTICAL_FAILED_ATTEMPTS } from '@/constants';

/** Tools that only read. A call to any OTHER tool may have changed something. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'fetch_image',
  'fetch_url',
  'load_skill',
  'read_file',
  'read_pdf',
  'render_mermaid',
  'search_files',
  'search_mcp_tools',
  'web_search',
]);

/**
 * Status checks: asking again is the point, so they are never refused. They
 * report on a process that may have been writing files, so they also count as
 * a possible change.
 */
const STATUS_TOOLS: ReadonlySet<string> = new Set(['check_process_output']);

function fingerprintOf(toolName: string, args: unknown): string {
  return `${toolName}:${JSON.stringify(args)}`;
}

export class RepeatCallGuard {
  private readonly seen = new Set<string>();
  private readonly failures = new Map<string, number>();

  /**
   * Returns true when the call must be refused. Otherwise records it, first
   * forgetting every earlier call if this one may change something.
   */
  refuses(toolName: string, args: unknown): boolean {
    if (STATUS_TOOLS.has(toolName)) {
      this.reset();
      return false;
    }
    const fingerprint = fingerprintOf(toolName, args);
    if (this.seen.has(fingerprint)) return true;
    // An unknown name (an MCP tool, a tool added later) is assumed to write.
    if (!READ_ONLY_TOOLS.has(toolName)) {
      // It keeps its own count, or a writing call that always fails would
      // forget it each time and never be refused.
      const own = this.failures.get(fingerprint);
      this.reset();
      if (own !== undefined) this.failures.set(fingerprint, own);
    }
    this.seen.add(fingerprint);
    return false;
  }

  /** The call that was let through failed: allow it again, a limited number of times. */
  recordFailure(toolName: string, args: unknown): void {
    if (STATUS_TOOLS.has(toolName)) return;
    const fingerprint = fingerprintOf(toolName, args);
    const count = (this.failures.get(fingerprint) ?? 0) + 1;
    this.failures.set(fingerprint, count);
    if (count < MAX_IDENTICAL_FAILED_ATTEMPTS) this.seen.delete(fingerprint);
  }

  /** True when this exact call has used up its runs by failing. */
  failedTooOften(toolName: string, args: unknown): boolean {
    const count = this.failures.get(fingerprintOf(toolName, args)) ?? 0;
    return count >= MAX_IDENTICAL_FAILED_ATTEMPTS;
  }

  /** Forget every call: the world, or what the agent can still see, changed. */
  reset(): void {
    this.seen.clear();
    this.failures.clear();
  }
}
