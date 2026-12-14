/**
 * A fenced markdown block that can hold ANY text verbatim: the fence is one
 * backtick longer than the longest run of backticks in the text, so a code
 * block inside a tool result cannot close it early. Used by `/dump`
 * (`historyDump.ts`, `subagentTraceDump.ts`).
 */

function longestBacktickRun(text: string): number {
  let maxRun = 0;
  let currentRun = 0;

  for (const char of text) {
    if (char === '`') {
      currentRun += 1;
      if (currentRun > maxRun) {
        maxRun = currentRun;
      }
    } else {
      currentRun = 0;
    }
  }

  return maxRun;
}

/** `text` in a fence that it cannot close, with Windows line endings made `\n`. */
export function fencedBlock(text: string, language = 'text'): string {
  const normalized = text.replaceAll('\r\n', '\n');
  const fenceLength = Math.max(3, longestBacktickRun(normalized) + 1);
  const fence = '`'.repeat(fenceLength);
  return `${fence}${language}\n${normalized}\n${fence}`;
}
