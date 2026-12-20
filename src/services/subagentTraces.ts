/**
 * The server's copy of what the sub-agents of each `run_subagents` call did.
 *
 * WHY IT EXISTS. While a batch runs, the page shows each agent's output live
 * (the `subagent_*` SSE events). The page's copy goes away when the turn ends —
 * the end-of-turn reload reads the database — so the server keeps its own copy
 * and persists it ON THE TOOL MESSAGE that answers the call
 * (`ChatMessage.subagentTraces`). Hung on that message, a trace is kept and
 * dropped with it, so it has a position by construction.
 *
 * THE KEY IS (tool call id, agent id), NOT the agent id alone. Agent ids are
 * chosen by the model and are reused ("researcher" in turn 3 and again in turn
 * 9, or in two calls of one assistant message); keyed by the agent id alone they
 * all landed in one bucket. A call's agents live only inside that call.
 *
 * THE STEP RULES are the page's, exactly: both apply every write through
 * `applySubagentStepEvent` (src/services/subagentSteps.ts), and the events the
 * route sends carry the turn this book resolved, so the trace the user watched
 * is the trace that is saved.
 */

import type {
  SubagentContextUsage,
  SubagentNoticeTone,
  SubagentStep,
  SubagentToolResult,
  SubagentTrace,
} from '@/services/adapters/llmAdapter';

import {
  applySubagentStepEvent,
  lastTurnOf,
  type SubagentChunkKind,
} from '@/services/subagentSteps';

export class SubagentTraceBook {
  /** call id → agent id → steps. `Map` keeps first-write order, which is the order shown. */
  private readonly calls = new Map<string, Map<string, SubagentStep[]>>();
  /** call id → agent id → the turn of the agent's final report (Phase 3). */
  private readonly finals = new Map<string, Map<string, number>>();
  /** call id → agent id → the agent's latest context usage. */
  private readonly contexts = new Map<string, Map<string, SubagentContextUsage>>();

  /**
   * One logical line of an agent's own output: a notice, or a progress line of
   * the tool card `options.nestedCallId` names. Returns the turn it was filed
   * under (the line's own, or the agent's latest when it has none), so the
   * event the page receives names the same turn.
   */
  appendLine(
    callId: string,
    agentId: string,
    line: string,
    turn?: number,
    options: { tone?: SubagentNoticeTone; nestedCallId?: string } = {}
  ): number {
    const agents = this.agentsOf(callId);
    const steps = agents.get(agentId) ?? [];
    const resolved = turn ?? lastTurnOf(steps);
    agents.set(
      agentId,
      applySubagentStepEvent(steps, {
        kind: 'line',
        turn: resolved,
        text: line,
        ...(options.tone ? { tone: options.tone } : {}),
        ...(options.nestedCallId === undefined ? {} : { callId: options.nestedCallId }),
      })
    );
    return resolved;
  }

  /** A tool the agent started: a new card. Returns the turn it was filed under. */
  startTool(
    callId: string,
    agentId: string,
    tool: { nestedCallId: string; name: string; arguments: string },
    turn?: number
  ): number {
    const agents = this.agentsOf(callId);
    const steps = agents.get(agentId) ?? [];
    const resolved = turn ?? lastTurnOf(steps);
    agents.set(
      agentId,
      applySubagentStepEvent(steps, {
        kind: 'toolStart',
        turn: resolved,
        callId: tool.nestedCallId,
        name: tool.name,
        arguments: tool.arguments,
      })
    );
    return resolved;
  }

  /** A tool finished: its full result goes on its card. False when there is no such card. */
  finishTool(
    callId: string,
    agentId: string,
    nestedCallId: string,
    result: SubagentToolResult
  ): boolean {
    const agents = this.calls.get(callId);
    const steps = agents?.get(agentId);
    if (!agents || !steps) return false;
    const next = applySubagentStepEvent(steps, {
      kind: 'toolResult',
      callId: nestedCallId,
      result,
    });
    if (next === steps) return false;
    agents.set(agentId, next);
    return true;
  }

  /** Streamed model text (thinking or content). Returns the turn it was filed under. */
  appendChunk(
    callId: string,
    agentId: string,
    type: SubagentChunkKind,
    text: string,
    turn?: number
  ): number {
    const agents = this.agentsOf(callId);
    const steps = agents.get(agentId) ?? [];
    const resolved = turn ?? lastTurnOf(steps);
    agents.set(
      agentId,
      applySubagentStepEvent(steps, { kind: 'chunk', type, turn: resolved, text })
    );
    return resolved;
  }

  /**
   * Drop the thinking and text a failed turn streamed (its notices stay).
   * Returns whether anything was dropped — when nothing was, the caller sends
   * no event. An agent left with no steps at all is removed.
   */
  dropTurn(callId: string, agentId: string, turn: number): boolean {
    const agents = this.calls.get(callId);
    const steps = agents?.get(agentId);
    if (!agents || !steps) return false;
    const next = applySubagentStepEvent(steps, { kind: 'dropTurn', turn });
    if (next === steps) return false;
    if (next.length > 0) {
      agents.set(agentId, next);
    } else {
      agents.delete(agentId);
    }
    return true;
  }

  /**
   * The agent finished, and `turn` produced its report. False (and nothing
   * recorded) for an agent that wrote nothing: there is no trace to mark.
   */
  markFinal(callId: string, agentId: string, turn: number): boolean {
    if (!this.calls.get(callId)?.has(agentId)) return false;
    let agents = this.finals.get(callId);
    if (!agents) {
      agents = new Map();
      this.finals.set(callId, agents);
    }
    agents.set(agentId, turn);
    return true;
  }

  /** The agent's latest context usage; saved with its trace. */
  reportContext(callId: string, agentId: string, usage: SubagentContextUsage): void {
    let agents = this.contexts.get(callId);
    if (!agents) {
      agents = new Map();
      this.contexts.set(callId, agents);
    }
    agents.set(agentId, { ...usage });
  }

  /** The latest turn an agent has written in, or 0. */
  latestTurn(callId: string, agentId: string): number {
    return lastTurnOf(this.calls.get(callId)?.get(agentId) ?? []);
  }

  /** The traces of one call, in the order the agents first wrote. The call is forgotten. */
  take(callId: string): SubagentTrace[] {
    const agents = this.calls.get(callId);
    const finals = this.finals.get(callId);
    this.calls.delete(callId);
    this.finals.delete(callId);
    const contexts = this.contexts.get(callId);
    this.contexts.delete(callId);
    if (!agents) return [];
    return [...agents].map(([agentId, steps]) => {
      const finalTurn = finals?.get(agentId);
      const contextUsage = contexts?.get(agentId);
      return {
        agentId,
        steps,
        ...(finalTurn === undefined ? {} : { finalTurn }),
        ...(contextUsage ? { contextUsage } : {}),
      };
    });
  }

  private agentsOf(callId: string): Map<string, SubagentStep[]> {
    let agents = this.calls.get(callId);
    if (!agents) {
      agents = new Map();
      this.calls.set(callId, agents);
    }
    return agents;
  }
}
