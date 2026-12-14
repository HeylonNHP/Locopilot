import type {
  SubagentContextUsage,
  SubagentNoticeTone,
  SubagentToolResult,
} from '@/services/adapters/llmAdapter';

import { stripControlSequences } from './textSanitizer';

/** How a sub-agent's line is filed: as a notice in a tone, or as a tool card's progress. */
export interface AgentLineOptions {
  tone?: SubagentNoticeTone;
  nestedCallId?: string;
}

export interface ToolOutputSink {
  writeLine(message: string): void;
  writeInline(message: string): void;
  clearInline(): void;
  /**
   * Optional: attribute a completed output line to a sub-agent without
   * embedding a display-only prefix in the line's text. The message should
   * represent one logical line; callers split multiline writes before
   * forwarding them.
   *
   * `turn` is the agent's model-call number (see `withAgentTurn` in
   * src/tools/impl/subAgentTool.ts); absent for a line written outside an
   * agent's loop, which then joins the agent's latest turn.
   *
   * `options.nestedCallId` files the line as PROGRESS of that tool card
   * (`startAgentTool`); without it the line is a notice, shown in
   * `options.tone` (default `info`). The tone is chosen where the line is
   * written, never parsed from its text.
   */
  writeAgentLine?(
    agentId: string,
    message: string,
    turn?: number,
    options?: AgentLineOptions
  ): void;
  /**
   * Optional: a sub-agent started a tool. `nestedCallId` is the card's key
   * within the agent (`<turn>.<index>`, made by the sub-agent loop);
   * `args` is the JSON text the model sent.
   */
  startAgentTool?(
    agentId: string,
    nestedCallId: string,
    name: string,
    args: string,
    turn?: number
  ): void;
  /** Optional: the tool of that card finished; `result.text` is what the agent's model read. */
  finishAgentTool?(agentId: string, nestedCallId: string, result: SubagentToolResult): void;
  /**
   * Optional: the agent finished, and `turn` is the turn whose text is the
   * report it returned (Phase 3). Not called for an agent that was stopped or
   * returned no text.
   */
  markAgentFinal?(agentId: string, turn: number): void;
  /**
   * Optional: called with raw LLM token chunks during a sub-agent turn so
   * callers (e.g. the web SSE route) can stream thinking/content live.
   * The default terminal sink ignores this — it only shows finalised output.
   */
  writeAgentChunk?(
    agentId: string,
    type: 'thinking' | 'content',
    text: string,
    turn?: number
  ): void;
  /**
   * Optional: report live tokens-per-second during a sub-agent turn so the
   * web UI can show the sub-agent's generation speed in the status bar.
   */
  reportTps?(tps: number | null): void;
  /**
   * Optional: report how full a sub-agent's context window is, at the loop's
   * boundaries (after a tool-call turn, after a compaction), never per chunk.
   * The web UI shows it in the agent's trace header.
   */
  reportAgentContext?(agentId: string, usage: SubagentContextUsage): void;
  /**
   * Optional: drop what a sub-agent's failed turn streamed, so a re-issued
   * turn does not duplicate it. `turn` names the failed turn: its thinking
   * and text steps are removed, and its notices stay. `dropChars` is how much
   * it streamed (0 means nothing to drop).
   *
   * WHY THIS EXISTS. A sub-agent's turn that fails with a transient
   * provider error is RE-ISSUED (see the transient-retry branch in
   * src/tools/impl/subAgentTool.ts). The chunks the failed attempt already
   * streamed are already in the agent's bubble and in the text the caller
   * will persist, so without this the re-issued turn appends the SAME text
   * a second time.
   *
   * Only the failed turn goes: a sub-agent is a MULTI-TURN loop, and the
   * text of its EARLIER turns is never re-streamed, so it must survive. The
   * re-issued attempt gets a turn number of its own, so the drop can never
   * reach it.
   *
   * The sink owns whatever it has already shown for that agent, so the
   * implementation must drop BOTH the live bubble and the persisted text.
   * Like `writeAgentChunk`, this is OPTIONAL: every call site has to guard
   * it, because a sink that does not stream sub-agent output has nothing
   * to clear. A sink that DOES stream chunks but cannot clear them would
   * silently re-duplicate the text, so that case is logged instead of
   * passing unnoticed (see `clearTurnOutput` in
   * src/tools/impl/subAgentTool.ts).
   */
  clearAgentContent?(agentId: string, dropChars: number, turn?: number): void;
}

/**
 * The ONE key a sub-agent's output is filed under.
 *
 * WHY IT EXISTS. The chat route keeps every write for one sub-agent of a call
 * in one bucket (`SubagentTraceBook`), and that bucket becomes the agent's
 * client trace AND the trace saved on the call's tool message. Two agents whose
 * ids differ only in surrounding whitespace would collapse into ONE bucket —
 * one trace — and one agent's clear would drop the OTHER agent's text.
 *
 * So the id is canonicalised ONCE, at the source (the sub-agent tool), and
 * the route derives its bucket key from THIS function: the two spellings can
 * never drift apart. The rule is "strip the control sequences, then trim":
 * a carriage return or an escape sequence in an id would otherwise split
 * one id into two visual ids, and the surrounding whitespace is never
 * meaningful. An id that is empty after that falls back to the shared
 * `__subagent__` bucket.
 */
export function canonicalSubagentId(agentId: string): string {
  return stripControlSequences(agentId).trim() || '__subagent__';
}

export const noopToolOutputSink: ToolOutputSink = {
  writeLine(): void {},
  writeInline(): void {},
  clearInline(): void {},
};
