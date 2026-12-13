/**
 * Stops a sub-agent from asking for the same thing over and over, without
 * stopping it from asking again once the answer may be different.
 *
 * A call is refused only when the identical call (same tool, same arguments)
 * was made and nothing since could have changed its result.
 */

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

export class RepeatCallGuard {
  private readonly seen = new Set<string>();

  /**
   * Returns true when the call must be refused. Otherwise records it, first
   * forgetting every earlier call if this one may change something.
   */
  refuses(toolName: string, args: unknown): boolean {
    if (STATUS_TOOLS.has(toolName)) {
      this.reset();
      return false;
    }
    const fingerprint = `${toolName}:${JSON.stringify(args)}`;
    if (this.seen.has(fingerprint)) return true;
    // An unknown name (an MCP tool, a tool added later) is assumed to write.
    if (!READ_ONLY_TOOLS.has(toolName)) this.reset();
    this.seen.add(fingerprint);
    return false;
  }

  /** Forget every call: the world, or what the agent can still see, changed. */
  reset(): void {
    this.seen.clear();
  }
}
