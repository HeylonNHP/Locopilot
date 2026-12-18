import type { ChatMessage } from '@/app/lib/chatStore';
import type { SubagentNoticeTone, SubagentToolResult } from '@/services/adapters/llmAdapter';
import type { CompactStats } from '@/services/compact';
import type { CompactionSelection } from '@/services/sessionSelection';
import type { ChatPhase, DoneReason, SubagentChunkType } from '@/services/sseNames';
import type { ToolCallArguments } from '@/tools/tools';
import type { CompactionReasoningEffort, ReasoningEffort } from '@/types/chatConfig';
import type { ContextBreakdown } from '@/types/contextBreakdown';

/**
 * Token statistics payload emitted on the `done` SSE event.
 */
export interface SseTokenStats {
  promptEvalCount: number;
  evalCount: number;
  totalTokens: number;
  tokenLimit: number;
  /**
   * Turn-aggregate rates. Always present on `done` events; null means the
   * rate was unknown this turn (no generation observed, or the provider
   * reported neither durations nor usable counts) so the client must clear
   * any previous-turn value rather than keep displaying it.
   */
  promptTps?: number | null;
  evalTps?: number | null;
  /**
   * True when evalTps was derived from wall-clock time (provider reported no
   * eval durations); the UI tags such values "(est)".
   */
  evalTpsEstimated?: boolean;
  isEstimated?: boolean;
  /**
   * The model's runtime cap as known to the server at the end of the
   * turn. Mirrors the `status.modelContextLimit` field so the client
   * can rely on the `done` event alone to learn the cap on a turn
   * that emitted no informative `status` events (e.g. an instant
   * stop with no tool calls).
   */
  modelContextLimit?: number | null;
  /**
   * The reconciled context-window breakdown for this turn. `null` when the
   * server could not compute one (no resolved window); absent on the transient
   * `status` events, which must not clear the last completed turn's snapshot.
   */
  contextBreakdown?: ContextBreakdown | null;
}

/**
 * Payload map for every event emitted by the chat SSE stream in
 * `src/app/api/chat/route.ts`. Keeping the contract in one shared file lets
 * the producer and the consumer stay in sync at compile time.
 */
export interface SseEventPayloadMap {
  session_created: {
    sessionId: number;
    /**
     * The model selection the conversation was created with, so the browser
     * can build its row from what the server actually stored rather than
     * from whatever is on screen when the frame arrives.
     */
    model: string;
    providerId: string | null;
    /**
     * The conversation's compaction selection — ONE value, so it cannot be a
     * compaction model without the provider that serves it.
     */
    compaction: CompactionSelection;
    /** The main model's reasoning level; the server pins it at creation. */
    reasoningEffort: ReasoningEffort;
    /** The compaction model's reasoning level; the server pins it at creation. */
    compactionReasoningEffort: CompactionReasoningEffort;
  };
  thinking: { content: string };
  chunk: { content: string };
  /**
   * A tool call is starting. `toolCallId` is the id the call's result will
   * carry; it is how the live sub-agent traces find the card they belong to.
   */
  tool_call: {
    name: string;
    arguments: ToolCallArguments | Record<string, unknown>;
    toolCallId: string;
  };
  tool_result: { name: string; result: string; duration: number; toolCallId?: string };
  tool_progress: { name: string; message: string };
  /**
   * The three sub-agent events below carry the id of the `run_subagents` call
   * they belong to. The page files an agent's text under that call, so an agent
   * id that comes back in a later call starts a trace of its own.
   */
  /**
   * `turn` is the agent's model-call number the server filed the line or text
   * under (docs/SUBAGENT_BUBBLES_PLAN.md); the page applies the same step rule
   * (`applySubagentStepEvent`), so its trace matches the saved one.
   */
  subagent_output: {
    toolCallId: string;
    agentId: string;
    message: string;
    turn: number;
    /** A notice's tone; absent = info. */
    tone?: SubagentNoticeTone;
    /** Present when the line is progress of a tool card (`subagent_tool_call`). */
    nestedCallId?: string;
  };
  /**
   * A sub-agent started a tool: a new card in its trace. `nestedCallId` is the
   * card's key within the agent (`<turn>.<index>`, made by the sub-agent
   * loop), never the provider's call id.
   */
  subagent_tool_call: {
    toolCallId: string;
    agentId: string;
    turn: number;
    nestedCallId: string;
    name: string;
    arguments: string;
  };
  /** A sub-agent finished; `turn` is the turn whose text is its final report (Phase 3). */
  subagent_final: { toolCallId: string; agentId: string; turn: number };
  /** The tool of that card finished. `result.text` is the full text the agent's model read. */
  subagent_tool_result: {
    toolCallId: string;
    agentId: string;
    nestedCallId: string;
    result: SubagentToolResult;
  };
  subagent_chunk: {
    toolCallId: string;
    agentId: string;
    type: SubagentChunkType;
    text: string;
    turn: number;
  };
  /**
   * The server dropped what a sub-agent's failed turn streamed: the turn
   * failed with a transient provider error (or hit a context limit) and is
   * re-issued, and its text must not be shown (or persisted) twice.
   *
   * `dropTurn` names that turn. The page removes its thinking and text steps
   * (its notices stay) and drops the text still coalescing for that agent. The
   * re-issue has a turn number of its own, so replaying the event is safe.
   */
  clear_subagent: { toolCallId: string; agentId: string; dropTurn: number };
  /**
   * How full a sub-agent's context window is, sent at the sub-agent loop's
   * boundaries (after a tool-call turn, after a compaction). The page shows it
   * in the agent's trace header; it is not saved. See `SubagentContextUsage`.
   */
  subagent_context: {
    toolCallId: string;
    agentId: string;
    usedTokens: number;
    windowTokens: number;
    compactAtTokens: number;
  };
  approval_request: {
    requestId: string;
    toolName: string;
    args: ToolCallArguments | Record<string, unknown>;
    toolCallName?: string;
    fromSubAgent?: boolean;
  };
  status: {
    phase: ChatPhase;
    tokensUsed?: number;
    tokenLimit?: number;
    tps?: number | null;
    isEstimated?: boolean;
    iteration?: number;
    maxIterations?: number;
    attempt?: number;
    maxRetries?: number;
    /**
     * The model's runtime cap as known to the server. Set on every
     * `status` event so the client can render an authoritative cap
     * (e.g. "capped by model limit" in SettingsModal) without ever
     * computing the clamp itself. Null when the server has no
     * resolved cap (probes failed and no 400 has been observed).
     */
    modelContextLimit?: number | null;
    /**
     * Set on `phase: 'sampling_param_unsupported'` so the client UI
     * can identify which knob was rejected by the upstream (e.g.
     * `"temperature"`). The chat route has already folded the
     * verdict into the sampling-params cache for the next turn.
     */
    param?: string;
    /**
     * Set on `phase: 'model_switched'`. Confirms which models the turn is
     * actually using now that a `/api/chat/switch-model` request has been
     * applied, so the client can flip its "switching…" indicator only once
     * the swap has really taken effect. `compactionModel` is the resolved
     * value, so it equals `model` when the user is on "same as main".
     *
     * On `phase: 'model_switch_refused'` the same two fields name the
     * models the turn CONTINUES on, because a refused switch leaves the
     * turn exactly as it was.
     */
    model?: string;
    compactionModel?: string;
    /**
     * Set on `phase: 'compact_failed'` (optional): why the automatic
     * compaction threw, as the server's own text, cut to 300 characters.
     *
     * Set on `phase: 'model_switch_refused'`. The reason the switch was
     * REFUSED: the (model, provider) pair it named could not be honoured,
     * so the turn kept the model and the provider it already ran on. The
     * client shows it - a refused switch must never look like a
     * successful one, because `model_switched` is the only "the swap
     * landed" signal.
     */
    reason?: string;
    /**
     * Set on `phase: 'steer_applied'`. Identifies which queued steering
     * message (by the id `/api/chat/steer` returned) was just spliced into
     * the conversation, and whether it went to the main agent or a
     * sub-agent (with `agentId` when the latter) — lets the client match
     * this event back to the held composer draft and echo it into the
     * transcript.
     */
    steerId?: string;
    steerTarget?: 'main' | 'subagent';
    agentId?: string;
  };
  compact_progress: { message: string };
  compact: {
    messages: ChatMessage[];
    stats: CompactStats;
    /**
     * The context window the compacted history now has to fit — the window the
     * NEXT turn will run with, not the compaction model's. It lets the client
     * warn when a compaction succeeded and still left the history over the
     * limit (an outcome the user has to act on, and one the old payload could
     * only guess from its own idea of the cap).
     */
    tokenLimit?: number;
  };
  done: {
    content: string;
    thinking: string;
    sessionId: number;
    tokenStats: SseTokenStats;
    doneReason: DoneReason;
  };
  error: {
    message: string;
    /**
     * Set by the `/api/compact` route so the client can tell a client-side
     * disconnect (`client_abort` — the browser dropped the stream, and the
     * server may well have finished the work) from a genuine LLM/pipeline
     * failure (`llm_error`). Absent on the chat route's `error` events.
     */
    kind?: 'client_abort' | 'llm_error';
    /**
     * Set when the turn could not start because the session it belongs to no
     * longer exists (deleted in another tab). Retrying cannot help — there
     * is no session left to retry into — so the client drops the retry
     * payload instead of offering a Retry that fails the same way.
     */
    sessionMissing?: boolean;
  };
  write_error: { message: string };
  clear_assistant: object;
}
