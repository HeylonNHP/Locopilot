import type { ChatAction, DoneReason } from '@/app/lib/chatStore';
import type { SubagentNoticeTone, SubagentToolResult } from '@/services/adapters/llmAdapter';
import type { SubagentChunkKind } from '@/services/subagentSteps';
import type { SseEventPayloadMap } from '@/types/sse';

import { positiveInteger } from '@/app/lib/contextWindow';
import { switchFailureMessage } from '@/app/lib/switchModelClient';
import { formatCompactionFailureNotice, formatCompactionReceipt } from '@/services/compact/receipt';
import { SUBAGENT_RUNNER_TOOLS } from '@/tools/toolNames';

/**
 * Routing of one SSE event into the store actions it produces.
 *
 * The switch that used to live inside `useChatStream` is here as a pure
 * function: it reads only its arguments and returns the actions to dispatch
 * plus the few side effects the caller has to perform (coalescing a
 * sub-agent chunk, marking a failed turn, clearing a t/s read-out). Keeping
 * it free of refs and timers is what makes the routing testable — the
 * characterisation suite in `tests/sse-routing.test.mjs` asserts the exact
 * action sequence for every event type.
 *
 * Ownership (which session an event belongs to) is decided by the caller and
 * passed in through `SseRouteContext`, because the four events that route
 * differently — `approval_request`, `compact`, `done` and `subagent_chunk` —
 * each have their own rule.
 */

type SseEventPayload = SseEventPayloadMap[keyof SseEventPayloadMap];

type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
  k: infer I
) => void
  ? I
  : never;

/**
 * The identity the server stamps on every frame.
 *
 * `sessionId` is the session the turn belongs to, which is null until the
 * server has created one for a brand-new chat.
 */
export interface SseFrameEnvelope {
  /** The turn that produced the frame. */
  streamId?: string;
  /** The session the frame belongs to. */
  sessionId?: number | null;
  /** Frame counter within the turn. */
  seq?: number;
}

/** Parsed SSE event payload — the permissive bag shape the wire delivers. */
export type SseEventData = Partial<UnionToIntersection<SseEventPayload>> & SseFrameEnvelope;

const DONE_REASONS = ['stop', 'length', 'load', 'unload', 'unknown'] as const;

export function isDoneReason(value: string): value is DoneReason {
  return (DONE_REASONS as readonly string[]).includes(value);
}

/**
 * Everything the router needs to know about the world outside the event.
 *
 * Every field is resolved by the caller, which is the only place that knows
 * about the ownership maps, the visible session and the held steer draft.
 */
export interface SseRouteContext {
  /** Owner for ordinary dispatches. `undefined` keeps the legacy path where the action lands on whichever session is visible. */
  targetSessionId?: number | undefined;
  /** Owner for `approval_request`. */
  approvalOwner?: number | undefined;
  /** Owner for `compact`. */
  compactOwner?: number | undefined;
  /** Owner for the `done` reason. */
  doneOwner?: number | undefined;
  /** Owner for a sub-agent chunk, so its buffered text is flushed against the right session. */
  subagentOwner?: number | undefined;
  /** The steer draft of the OWNING session, which the server may have applied. */
  pendingSteerDraft?: { id: string; text: string } | null | undefined;
}

/**
 * A sub-agent turn number from an event, or `undefined` when the field is
 * missing or malformed (the step rule then files the write under the agent's
 * latest turn).
 */
function turnOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** A notice tone from an event; anything else reads as none (info). */
function toneOf(value: unknown): SubagentNoticeTone | undefined {
  return value === 'info' || value === 'warning' || value === 'error' ? value : undefined;
}

/** A tool result from an event, or `undefined` when it is malformed. */
function toolResultOf(value: unknown): SubagentToolResult | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { text, isError, images } = value as Record<string, unknown>;
  if (typeof text !== 'string') return undefined;
  const result: SubagentToolResult = { text, isError: isError === true };
  if (typeof images === 'number' && Number.isInteger(images) && images > 0) result.images = images;
  return result;
}

/** What the caller has to do after routing an event. */
export interface SseRouteOutcome {
  /** Store actions to dispatch, in order. */
  actions: ChatAction[];
  /** Sub-agent text that must be coalesced and flushed by the caller. */
  subagentChunk?: {
    toolCallId: string;
    agentId: string;
    type: SubagentChunkKind;
    /** Absent when the server sent none (an older server): the store resolves it. */
    turn?: number;
    text: string;
    owner?: number;
  };
  /**
   * The sub-agent (of that call) whose streamed output was dropped by the
   * server (its turn failed with a transient provider error and is
   * re-issued). The caller owns the coalescing buffer, so it has to drop that
   * agent's pending text too — otherwise the pending flush timer would append
   * the failed attempt's text to the trace the store just replaced.
   */
  clearedSubagent?: { toolCallId: string; agentId: string };
  /** The turn failed, so its retry payload must be preserved. */
  markFailed?: boolean;
  /** The live t/s read-out for the routed owner must be cleared. */
  clearTps?: boolean;
  /**
   * The end-of-turn rate fields must be cleared as well — for a turn that
   * failed, the previous turn's rates must not keep displaying as if they
   * belonged to it.
   */
  clearRates?: boolean;
}

const trace = (label: string, data?: Record<string, unknown>) => {
  if (process.env.NODE_ENV === 'development') {
    console.warn(`[trace] ${label}`, data ?? {});
  }
};

/**
 * The session a frame belongs to.
 *
 * The server stamps every frame with the session its turn belongs to, so
 * that answer wins. The client's own record of which session a turn belongs
 * to is the fallback, used only for frames that arrive before the server
 * has created the session.
 */
export function frameOwner(
  frameSessionId: number | null | undefined,
  fallback: number | undefined
): number | undefined {
  return typeof frameSessionId === 'number' ? frameSessionId : fallback;
}

/**
 * Route one SSE event into store actions.
 *
 * @param event  the SSE event name
 * @param data   the parsed payload
 * @param ctx    the ownership and ambient values the caller resolved
 */
export function routeSseEvent(
  event: string,
  data: SseEventData,
  ctx: SseRouteContext
): SseRouteOutcome {
  const actions: ChatAction[] = [];
  const {
    targetSessionId,
    approvalOwner,
    compactOwner,
    doneOwner,
    subagentOwner,
    pendingSteerDraft,
  } = ctx;

  switch (event) {
    case 'thinking': {
      actions.push({
        type: 'APPLY_ASSISTANT_DELTA',
        ...(typeof data.content === 'string' ? { thinking: data.content } : {}),
        ...(targetSessionId === undefined ? {} : { targetSessionId }),
      });
      break;
    }

    case 'chunk': {
      actions.push({
        type: 'APPLY_ASSISTANT_DELTA',
        ...(typeof data.content === 'string' ? { content: data.content } : {}),
        ...(targetSessionId === undefined ? {} : { targetSessionId }),
      });
      break;
    }

    case 'tool_call': {
      actions.push({
        type: 'ADD_MESSAGE',
        message: {
          role: 'tool',
          content: `🔧 **${data.name ?? ''}**\n\`\`\`json\n${JSON.stringify(data.arguments, null, 2)}\n\`\`\``,
          ...(data.name === undefined ? {} : { name: data.name }),
          // Display-only (NOT `tool_call_id`, which would make this card look
          // like a saved result): lets the sub-agent events find their card.
          ...(typeof data.toolCallId === 'string' ? { toolCallId: data.toolCallId } : {}),
        },
        ...(targetSessionId === undefined ? {} : { targetSessionId }),
      });
      trace('tool_call event', { name: data.name, hasToolCallId: false });
      break;
    }

    case 'approval_request': {
      actions.push({
        type: 'SHOW_APPROVAL',
        command: {
          name: data.toolName ?? data.name ?? '',
          args: data.args ?? {},
          ...(typeof data.toolCallName === 'string' ? { toolCallName: data.toolCallName } : {}),
        },
        ...(data.requestId === undefined ? {} : { requestId: data.requestId }),
        ...(approvalOwner === undefined ? {} : { targetSessionId: approvalOwner }),
      });
      break;
    }

    case 'tool_result': {
      actions.push({
        type: 'ADD_MESSAGE',
        message: {
          role: 'tool',
          content: `✅ **${data.name ?? ''}** (${data.duration ?? 0}ms)\n\n\`\`\`\n${data.result ?? ''}\n\`\`\``,
          ...(data.name === undefined ? {} : { name: data.name }),
          ...(data.toolCallId === undefined ? {} : { tool_call_id: data.toolCallId }),
        },
        ...(targetSessionId === undefined ? {} : { targetSessionId }),
      });
      // The run_subagents batch this result closes out is no longer
      // running anything — clear the steer-target toggle's "sub-agent
      // is active" signal. Sub-agents run sequentially, so there is
      // never more than one to disambiguate.
      if (data.name !== undefined && SUBAGENT_RUNNER_TOOLS.has(data.name)) {
        actions.push({
          type: 'SET_ACTIVE_SUBAGENT',
          agentId: null,
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
        });
      }
      trace('tool_result event', {
        name: data.name,
        toolCallId: data.toolCallId,
        contentLength: (data.result ?? '').length,
      });
      break;
    }

    case 'tool_progress': {
      actions.push({
        type: 'APPEND_TOOL_PROGRESS',
        ...(data.name === undefined ? {} : { name: data.name }),
        content: data.message ?? data.content ?? String(data),
        ...(targetSessionId === undefined ? {} : { targetSessionId }),
      });
      trace('tool_progress event', {
        name: data.name,
        contentPreview: (data.message ?? '').slice(0, 80),
      });
      break;
    }

    case 'subagent_output': {
      const outputAgentId = typeof data.agentId === 'string' ? data.agentId : '__subagent__';
      const outputTurn = turnOf(data.turn);
      const outputTone = toneOf(data.tone);
      actions.push(
        {
          type: 'SUBAGENT_OUTPUT',
          toolCallId: typeof data.toolCallId === 'string' ? data.toolCallId : '',
          agentId: outputAgentId,
          message: typeof data.message === 'string' ? data.message : String(data.message ?? ''),
          ...(outputTurn === undefined ? {} : { turn: outputTurn }),
          ...(outputTone === undefined ? {} : { tone: outputTone }),
          ...(typeof data.nestedCallId === 'string' ? { nestedCallId: data.nestedCallId } : {}),
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
        },
        {
          type: 'SET_ACTIVE_SUBAGENT',
          agentId: outputAgentId,
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
        }
      );
      break;
    }

    case 'subagent_tool_call': {
      // A sub-agent started a tool: a new card. Malformed fields degrade to
      // safe values; an event with no card key cannot be matched by its
      // progress or result, so it is ignored.
      const agentId = typeof data.agentId === 'string' ? data.agentId : '__subagent__';
      if (typeof data.nestedCallId === 'string') {
        const toolTurn = turnOf(data.turn);
        actions.push({
          type: 'SUBAGENT_TOOL_CALL',
          toolCallId: typeof data.toolCallId === 'string' ? data.toolCallId : '',
          agentId,
          nestedCallId: data.nestedCallId,
          name: typeof data.name === 'string' ? data.name : '',
          arguments: typeof data.arguments === 'string' ? data.arguments : '',
          ...(toolTurn === undefined ? {} : { turn: toolTurn }),
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
        });
      }
      actions.push({
        type: 'SET_ACTIVE_SUBAGENT',
        agentId,
        ...(targetSessionId === undefined ? {} : { targetSessionId }),
      });
      break;
    }

    case 'subagent_final': {
      // The agent finished: mark the turn of its report. A malformed turn
      // marks nothing (the trace is then drawn without a final report).
      const agentId = typeof data.agentId === 'string' ? data.agentId : '__subagent__';
      const finalTurn = turnOf(data.turn);
      if (finalTurn !== undefined) {
        actions.push({
          type: 'SUBAGENT_FINAL',
          toolCallId: typeof data.toolCallId === 'string' ? data.toolCallId : '',
          agentId,
          turn: finalTurn,
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
        });
      }
      break;
    }

    case 'subagent_tool_result': {
      const agentId = typeof data.agentId === 'string' ? data.agentId : '__subagent__';
      const result = toolResultOf(data.result);
      if (typeof data.nestedCallId === 'string' && result) {
        actions.push({
          type: 'SUBAGENT_TOOL_RESULT',
          toolCallId: typeof data.toolCallId === 'string' ? data.toolCallId : '',
          agentId,
          nestedCallId: data.nestedCallId,
          result,
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
        });
      }
      actions.push({
        type: 'SET_ACTIVE_SUBAGENT',
        agentId,
        ...(targetSessionId === undefined ? {} : { targetSessionId }),
      });
      break;
    }

    case 'subagent_chunk': {
      const agentId = typeof data.agentId === 'string' ? data.agentId : '__subagent__';
      const text = typeof data.text === 'string' ? data.text : String(data.text ?? '');
      const chunkTurn = turnOf(data.turn);
      actions.push({
        type: 'SET_ACTIVE_SUBAGENT',
        agentId,
        ...(subagentOwner === undefined ? {} : { targetSessionId: subagentOwner }),
      });
      // The text itself is coalesced by the caller, which owns the buffer
      // and the flush timer.
      return {
        actions,
        subagentChunk: {
          toolCallId: typeof data.toolCallId === 'string' ? data.toolCallId : '',
          agentId,
          type: data.type === 'thinking' ? 'thinking' : 'content',
          ...(chunkTurn === undefined ? {} : { turn: chunkTurn }),
          text,
          ...(subagentOwner === undefined ? {} : { owner: subagentOwner }),
        },
      };
    }

    case 'clear_subagent': {
      // The sub-agent's turn failed (a transient provider error, or a
      // context limit) and is re-issued, so what that turn streamed must go —
      // but the agent's EARLIER turns, and the failed turn's notices, STAY.
      // The server names the turn; the store drops it with the same rule the
      // server used (`applySubagentStepEvent`), so the live trace matches the
      // saved one. A clear with no usable turn changes nothing in the store.
      const agentId = typeof data.agentId === 'string' ? data.agentId : '__subagent__';
      const toolCallId = typeof data.toolCallId === 'string' ? data.toolCallId : '';
      const dropTurn = turnOf(data.dropTurn);
      if (dropTurn !== undefined) {
        actions.push({
          type: 'CLEAR_SUBAGENT_CONTENT',
          toolCallId,
          agentId,
          dropTurn,
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
        });
      }
      actions.push({
        type: 'SET_ACTIVE_SUBAGENT',
        agentId,
        ...(targetSessionId === undefined ? {} : { targetSessionId }),
      });
      // The caller owns the coalescing buffer, so it has to drop this
      // agent's pending text — the store action alone would leave the
      // failed attempt's partial text to be flushed AFTER the clear. Only the
      // failed turn is ever buffered at this point, so nothing else is lost.
      return { actions, clearedSubagent: { toolCallId, agentId } };
    }

    case 'subagent_context': {
      // Dispatched at once (not coalesced): it arrives at most once per
      // sub-agent turn, and it only replaces the trace's usage field.
      const nonNegative = (value: unknown): number =>
        typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
      actions.push({
        type: 'SUBAGENT_CONTEXT',
        toolCallId: typeof data.toolCallId === 'string' ? data.toolCallId : '',
        agentId: typeof data.agentId === 'string' ? data.agentId : '__subagent__',
        usage: {
          usedTokens: nonNegative(data.usedTokens),
          windowTokens: nonNegative(data.windowTokens),
          compactAtTokens: nonNegative(data.compactAtTokens),
        },
        ...(targetSessionId === undefined ? {} : { targetSessionId }),
      });
      break;
    }

    case 'status': {
      if (data.tokensUsed !== undefined && data.tokensUsed !== null) {
        actions.push({
          type: 'SET_TOKEN_STATS',
          stats: {
            totalTokens: data.tokensUsed,
            tokenLimit: data.tokenLimit ?? 0,
            promptEvalCount: 0,
            evalCount: data.tokensUsed,
            isEstimated: data.isEstimated ?? false,
            // The server reports the model's runtime cap on every
            // status event. Thread it through so the Settings
            // modal can decide whether to show the "capped by
            // model limit" row without conflating it with the
            // client's default-effective value before any server
            // response has arrived.
            // An absent field says nothing; only an explicit `null` is the
            // server saying it knows no maximum.
            ...(data.modelContextLimit === undefined
              ? {}
              : { modelContextLimit: data.modelContextLimit }),
          },
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
        });
      }
      if (data.tps !== undefined) {
        actions.push({
          type: 'SET_CURRENT_TPS',
          tps: data.tps,
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
        });
      }
      // The server emits a `vision_unsupported` status phase when
      // a 400 indicates the active model rejected image input. The
      // server has already folded the discovery into its
      // per-(baseUrl, modelName) vision cache, so the client only
      // needs to update its own display state for the warning UI.
      // Any other phase is left alone — visionState is initialized
      // to 'unknown' and updated only on this signal.
      const { phase, reason, model: switchedModel } = data;
      if (phase === 'vision_unsupported') {
        actions.push({ type: 'SET_VISION_STATE', state: 'unsupported' });
      }
      // A compaction that THREW. The server awaits a compaction before it makes
      // the next model call, so a call starting is itself proof that no
      // compaction is running (below) — but only `compact` cleared the progress
      // lines, and a failure sends no `compact`. They stayed on the status bar
      // while the turn went on, so the bar claimed a compaction was in progress
      // during a response and tool calls. Clear them, and say what happened.
      if (phase === 'compact_failed') {
        actions.push(
          {
            type: 'CLEAR_COMPACT_PROGRESS',
            ...(targetSessionId === undefined ? {} : { targetSessionId }),
          },
          {
            type: 'ADD_MESSAGE',
            message: {
              role: 'system',
              content: formatCompactionFailureNotice(typeof reason === 'string' ? reason : null),
            },
            ...(targetSessionId === undefined ? {} : { targetSessionId }),
          }
        );
      }
      // The invariant itself, for every path that leaves progress lines behind
      // (a failure, an abort, a no-op): the server sends `thinking` as it starts
      // a model call, which it only does once the compaction before it is over.
      if (phase === 'thinking') {
        actions.push({
          type: 'CLEAR_COMPACT_PROGRESS',
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
        });
      }
      // The running turn has taken a requested model switch on board.
      // The server re-resolved vision support for the new model, so the
      // previous model's verdict no longer applies — reset it to
      // 'unknown' and let the next 400-driven discovery speak.
      if (phase === 'model_switched') {
        // The pending flag belongs to the session whose turn took the switch.
        if (targetSessionId !== undefined) {
          actions.push({
            type: 'SET_MODEL_SWITCH_PENDING',
            sessionId: targetSessionId,
            pending: false,
          });
        }
        actions.push({ type: 'SET_VISION_STATE', state: 'unknown' });
      }
      // The server REFUSED a requested model switch: the (model, provider)
      // pair it named could not be honoured, so the turn kept the model
      // and the provider it already runs on.
      //
      // The pending flag must be cleared - nothing else would clear it,
      // because no `model_switched` follows a refusal - and the reason must
      // reach the user. A refusal nobody sees looks exactly like a
      // successful switch.
      if (phase === 'model_switch_refused') {
        if (targetSessionId !== undefined) {
          actions.push({
            type: 'SET_MODEL_SWITCH_PENDING',
            sessionId: targetSessionId,
            pending: false,
          });
        }
        actions.push({
          type: 'SET_ERROR',
          error: switchFailureMessage(
            'The model switch was refused',
            typeof reason === 'string' ? reason : null,
            // The frame names the model the turn CONTINUES on.
            { outcome: 'refused', runningModel: switchedModel }
          ),
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
        });
      } // The server has spliced a queued steering message into the
      // conversation. Only now — not when the send was first accepted
      // — do we echo it into the transcript and release the held
      // draft, matching on `steerId` so a stale ack from an earlier
      // draft (e.g. after a fast-follow second steer) can't clear the
      // wrong one.
      if (phase === 'steer_applied') {
        const { steerId } = data;
        // The draft is the owning session's, so an ack can only ever release
        // the draft of the conversation whose turn sent it.
        if (
          pendingSteerDraft &&
          pendingSteerDraft.id === steerId &&
          targetSessionId !== undefined
        ) {
          actions.push(
            {
              type: 'ADD_MESSAGE',
              message: { role: 'user', content: pendingSteerDraft.text },
              targetSessionId,
            },
            { type: 'RELEASE_STEER_DRAFT', sessionId: targetSessionId, id: steerId }
          );
        }
      }
      break;
    }

    case 'compact_progress': {
      if (typeof data.message === 'string') {
        actions.push({
          type: 'COMPACT_PROGRESS',
          message: data.message,
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
        });
      }
      break;
    }

    case 'compact': {
      // Clear stale compaction phases so the streaming indicator
      // switches back to "Streaming..." once compaction finishes
      // and the model resumes generating.
      actions.push({
        type: 'CLEAR_COMPACT_PROGRESS',
        ...(targetSessionId === undefined ? {} : { targetSessionId }),
      });

      // Guard SET_MESSAGES and SET_TOKEN_STATS with the owning session so a
      // compaction that completes after the user has switched sessions cannot
      // overwrite the newly-viewed session's message list or token stats.
      if (Array.isArray(data.messages)) {
        actions.push({
          type: 'SET_MESSAGES',
          messages: data.messages,
          ...(compactOwner === undefined ? {} : { targetSessionId: compactOwner }),
        });
      }
      // The window this history now has to fit. The server sends it with the
      // event (it is the window the NEXT turn runs with, which the client
      // cannot derive when a provider clamps the configured value). A frame
      // that carries none (an older server) leaves the limit UNKNOWN — the
      // client no longer substitutes its own setting or a default, because a
      // stand-in written here was promoted into `effectiveNumCtx` as if the
      // server had reported it.
      const tokenLimit = positiveInteger(data.tokenLimit);
      if (typeof data.stats?.newTokenCount === 'number') {
        actions.push({
          type: 'SET_TOKEN_STATS',
          stats: {
            promptEvalCount: data.stats.newTokenCount,
            evalCount: 0,
            totalTokens: data.stats.newTokenCount,
            ...(tokenLimit === null ? {} : { tokenLimit }),
            // The server clears the stored snapshot on compaction (the
            // Messages slice is stale); clear the in-memory copy too so the
            // popover shows its degraded state until the next turn.
            contextBreakdown: null,
          },
          ...(compactOwner === undefined ? {} : { targetSessionId: compactOwner }),
        });
      } else {
        actions.push({
          type: 'CLEAR_TOKEN_STATS',
          ...(compactOwner === undefined ? {} : { targetSessionId: compactOwner }),
        });
      }
      // The same receipt the manual `/compact` shows, built by the same pure
      // formatter — the two paths used to word this event differently.
      const receipt = formatCompactionReceipt({
        oldTokenCount: data.stats?.oldTokenCount ?? null,
        newTokenCount: data.stats?.newTokenCount ?? null,
        tokenLimit,
        automatic: true,
      });
      actions.push({
        type: 'ADD_MESSAGE',
        message: { role: 'system', content: receipt.text },
        ...(compactOwner === undefined ? {} : { targetSessionId: compactOwner }),
      });
      // A compaction that produced a history still too large for the window is
      // the one outcome the user has to act on, and it used to be silent here.
      // It goes in its OWN bubble so the status line stays one line.
      if (receipt.warning !== null) {
        actions.push({
          type: 'ADD_MESSAGE',
          message: { role: 'system', content: receipt.warning },
          ...(compactOwner === undefined ? {} : { targetSessionId: compactOwner }),
        });
      }
      break;
    }

    case 'done': {
      // Do NOT call SET_CURRENT_SESSION here. If the user switched sessions
      // while a stream was running, dispatching SET_CURRENT_SESSION(A) would
      // forcibly snap the UI back to session A against the user's will.
      // session_created already handles new-session ID assignment; for
      // existing sessions this dispatch was always a redundant no-op at best.
      // A background session's final tokenStats land in its slot and are on
      // screen when the user returns.
      if (data.tokenStats) {
        actions.push({
          type: 'SET_TOKEN_STATS',
          stats: data.tokenStats,
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
        });
      }
      // A switch asked for while the FINAL answer was streaming has no tool
      // step left to land on, so it is never applied to this turn (the saved
      // selection applies from the next one). Without this the "(switching...)"
      // badge stays until the end-of-turn reload from the database finishes
      // and `STOP_STREAMING` runs; the turn is over now, so say so now.
      //
      // Scoped to the done OWNER (the session whose turn this `done` ends),
      // so it can never touch another conversation's switch state. The owner
      // is always set on the live path; the guard covers a caller that has
      // none.
      if (doneOwner !== undefined) {
        actions.push({ type: 'SET_MODEL_SWITCH_PENDING', sessionId: doneOwner, pending: false });
      }
      const doneToolCalls = (data as { tool_calls?: Array<{ id?: string }> }).tool_calls;
      trace('done event', {
        hasToolCalls: !!doneToolCalls?.length,
        toolCallCount: doneToolCalls?.length ?? 0,
        toolCallIds: doneToolCalls?.map((tc) => tc.id),
      });
      if (typeof data.doneReason === 'string') {
        // Normalize the server-side value to our DoneReason union. The server
        // coerces missing values to 'stop' and is the source of truth for
        // valid values; this is purely defensive.
        const { doneReason } = data;
        const reason: DoneReason = isDoneReason(doneReason) ? doneReason : 'unknown';
        actions.push({
          type: 'SET_DONE_REASON',
          reason,
          ...(doneOwner === undefined ? {} : { targetSessionId: doneOwner }),
        });
      }
      // The live rough estimate is superseded by the authoritative
      // tokenStats just applied. Clear it scoped to the owning session —
      // an unscoped clear would wipe the VISIBLE session's badge when a
      // background stream finishes.
      //
      // Only the live read-out is cleared: the end-of-turn rates in
      // `tokenStats` were just delivered by the server and are the numbers
      // the user wants to see.
      return { actions, clearTps: true };
    }

    case 'error': {
      // LLM / network failure during streaming. Mark the request
      // as failed (so the user's retry payload is preserved)
      // and surface the message to the owning session.
      const errorMessage = typeof data.message === 'string' ? data.message : 'Unknown error';
      // The turn is over, so a switch that was waiting for its next tool step
      // never will be applied.
      if (targetSessionId !== undefined) {
        actions.push({
          type: 'SET_MODEL_SWITCH_PENDING',
          sessionId: targetSessionId,
          pending: false,
        });
      }
      if (targetSessionId === undefined) {
        actions.push({ type: 'SET_ERROR', error: errorMessage });
      } else {
        actions.push({ type: 'SET_ERROR', error: errorMessage, targetSessionId });
      }
      // An errored turn has no t/s of its own — clear both the live
      // value and any previous turn's end-of-turn rate (the store merge
      // would otherwise keep displaying the old rate).
      //
      // A turn whose session no longer exists is the exception: retrying
      // would fail exactly the same way, so the turn is not marked as
      // failed and its retry payload is dropped.
      return {
        actions,
        markFailed: !data.sessionMissing,
        clearTps: true,
        clearRates: true,
      };
    }

    case 'write_error': {
      // Persistence failure for a session-messages write. Surface the
      // message to the user; the DB and the LLM-observed in-memory
      // state have diverged. Marking the request as failed prevents
      // the retry payload from being cleared so the user can retry.
      const writeErrorMessage =
        typeof data.message === 'string'
          ? `Failed to save message to database: ${data.message}`
          : 'Failed to save message to database: Unknown error';
      if (targetSessionId === undefined) {
        actions.push({ type: 'SET_ERROR', error: writeErrorMessage });
      } else {
        actions.push({ type: 'SET_ERROR', error: writeErrorMessage, targetSessionId });
      }
      // A persistence failure is still a failed turn as far as the t/s
      // read-out is concerned — clear both the live value and any stale
      // end-of-turn rate.
      return { actions, markFailed: true, clearTps: true, clearRates: true };
    }

    case 'clear_assistant': {
      actions.push({
        type: 'REMOVE_LAST_ASSISTANT',
        ...(targetSessionId === undefined ? {} : { targetSessionId }),
      });
      break;
    }

    default: {
      break;
    }
  }

  return { actions };
}
