import type { SubagentStep } from '@/services/adapters/llmAdapter';

/**
 * The one line a folded sub-agent turn shows (docs/SUBAGENT_BUBBLES_PLAN.md,
 * Phase 3): once an agent has a final report, its earlier turns fold to this
 * line, and a click opens them. It says what the turn holds, so a folded turn
 * is never mistaken for an empty one:
 *
 *   "reasoning · text · 2 tool calls (web_search, fetch_url), 1 failed · 1 warning"
 *
 * Pure, type imports only.
 */
export function summariseTurn(steps: readonly SubagentStep[]): string {
  const parts: string[] = [];
  if (steps.some((step) => step.kind === 'thinking' && step.text.trim() !== '')) {
    parts.push('reasoning');
  }
  if (steps.some((step) => step.kind === 'text' && step.text.trim() !== '')) {
    parts.push('text');
  }

  const tools = steps.filter((step) => step.kind === 'tool');
  if (tools.length > 0) {
    const names = [...new Set(tools.map((tool) => tool.name || 'unnamed tool'))];
    const failed = tools.filter((tool) => tool.result?.isError === true).length;
    parts.push(
      `${countOf(tools.length, 'tool call')} (${names.join(', ')})${failed > 0 ? `, ${failed} failed` : ''}`
    );
  }

  const notices = steps.filter((step) => step.kind === 'notice');
  const errors = notices.filter((notice) => notice.tone === 'error').length;
  const warnings = notices.filter((notice) => notice.tone === 'warning').length;
  const info = notices.length - errors - warnings;
  if (errors > 0) parts.push(countOf(errors, 'error'));
  if (warnings > 0) parts.push(countOf(warnings, 'warning'));
  if (info > 0) parts.push(countOf(info, 'note'));

  return parts.length > 0 ? parts.join(' · ') : 'nothing shown';
}

function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
