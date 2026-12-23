import axios, { type AxiosInstance } from 'axios';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import OpenAI from 'openai';
import type {
  EasyInputMessage,
  FunctionTool,
  Response,
  ResponseCreateParamsBase,
  ResponseFunctionCallOutputItemList,
  ResponseFunctionToolCall,
  ResponseInputItem,
  ResponseInputTextContent,
  ResponseOutputItem,
  ResponseOutputMessage,
  ResponseReasoningItem,
  ResponseStreamEvent,
  ResponseTextConfig,
} from 'openai/resources/responses/responses';
import type { Stream } from 'openai/streaming';

import type { AdapterRetryConfig } from '@/types/chatConfig';

import { debugLog } from '@/app/lib/debugLogger';
import { DEFAULT_ADAPTER_RETRY, RETRY_MAX_ATTEMPTS_LIMIT } from '@/services/configDefaults';
import { loadConfig } from '@/services/configManager';
import {
  classifyContextLimitError,
  getOpenAICompatibleContextLimit,
  parseUnsupportedParamFromError,
} from '@/services/llmContextLimit';
import {
  getRetryAfterDelayMs,
  hasRetryableMessage,
  isRetryableNetworkCode,
} from '@/services/retryable';
import {
  isKnownSamplingParam,
  peekSamplingParamSupportMap,
  recordDiscoveredUnsupportedParam,
  type SamplingParamName,
  type SamplingParamSupportMap,
} from '@/services/samplingParamsCache';
import {
  recordDiscoveredNoToolMedia,
  resolveToolMediaSupport,
} from '@/services/toolMediaCache';

import type {
  ChatApiResponse,
  ChatMessage,
  ChatParams,
  LlmAdapter,
  LlmModel,
  LlmModelInfo,
  LlmRequestContext,
  StreamChatParams,
  ToolCall,
} from './llmAdapter';

// ── Per-request OpenAI client ──────────────────────────────────────────────
// We must NOT keep a single module-level client configured for one
// provider/apiKey — two concurrent requests with different credentials would
// race on the singleton. Instead, `buildClient(ctx)` returns a fresh OpenAI
// instance per call.

let legacyClientWarningShown = false;

function legacyClientWarning(): void {
  if (legacyClientWarningShown) return;
  legacyClientWarningShown = true;
  console.warn(
    '[openaiCompatibleAdapter] setApiKey/clearApiKey are deprecated no-ops; ' +
      'pass apiKey via the per-request LlmRequestContext instead.'
  );
}

/**
 * Build a per-request OpenAI client for the OpenAI-compatible provider.
 * The `baseURL` and `apiKey` come from the request context so concurrent
 * requests with different credentials never leak state.
 */
function buildClient(ctx: LlmRequestContext): OpenAI {
  const baseURL = `${ctx.baseUrl.replace(/\/+$/, '')}/v1`;
  return new OpenAI({
    baseURL,
    apiKey: ctx.apiKey || 'sk-placeholder',
    // Some OpenAI-compatible providers (e.g. Ollama, LM Studio) don't
    // require an API key. The SDK requires a non-empty string, so we
    // provide a placeholder when none is configured.
    dangerouslyAllowBrowser: true,
    // The SDK's own retry layer is switched OFF, deliberately.
    //
    // Left at its default (2), it sat UNDERNEATH this adapter's
    // `withRetryAround` (3 attempts by default), so a persistently
    // 429ing endpoint saw up to 3 x 3 = 9 upstream requests — and the
    // SDK's count was not configurable, while the adapter's is (the
    // `retry` block in config.json). Two retry layers for one request is
    // one layer too many.
    //
    // Turning it off makes the adapter's layer the only one, which also
    // makes `isConnectionFailure` load-bearing: the SDK used to cover
    // connection failures, and the adapter did not.
    maxRetries: 0,
  });
}

/**
 * Build a per-request axios client for the OpenAI-compatible provider.
 * Used only for model listing (/v1/models) which the SDK doesn't expose
 * for custom endpoints.
 */
function buildAxiosClient(ctx: LlmRequestContext): AxiosInstance {
  if (ctx.apiKey && ctx.apiKey.length > 0) {
    return axios.create({
      headers: { Authorization: `Bearer ${ctx.apiKey}` },
    });
  }
  return axios;
}

/**
 * @deprecated Configure the apiKey via the per-request LlmRequestContext
 * passed to `sendChat`/`sendChatStream`. This no-op is kept so legacy
 * callers do not crash.
 */
export function setApiKey(_apiKey: string): void {
  legacyClientWarning();
}

/**
 * @deprecated Configure the apiKey via the per-request LlmRequestContext
 * passed to `sendChat`/`sendChatStream`. This no-op is kept so legacy
 * callers do not crash.
 */
export function clearApiKey(): void {
  legacyClientWarning();
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function stripImagesFromMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    if (!message.images || message.images.length === 0) {
      return message;
    }
    const { images: _images, ...rest } = message;
    return rest;
  });
}

/**
 * Detect the MIME type of a base64-encoded image from its magic bytes.
 * Falls back to image/jpeg when the format cannot be determined.
 */
function detectImageMimeTypeFromBase64(base64: string): string {
  try {
    const buf = Buffer.from(base64.slice(0, 8), 'base64');
    if (buf.length < 4) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
      return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46)
      return 'image/webp';
    if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  } catch {
    return 'image/jpeg';
  }
  return 'image/jpeg';
}

/**
 * Recursively strip `description` fields from a tool parameter schema object.
 * Some providers (e.g. Airia) reject description fields inside nested
 * items.properties, even though they are valid JSON Schema.
 *
 * The walker is context-aware: it tracks whether the current object is the
 * value of a `properties` key (in which case its children are property
 * *names*, not schema keywords) or just a property declaration (in which
 * case its `description` child is an annotation that should be stripped).
 *
 * Without this distinction, a tool whose schema declares a property named
 * `description` (e.g. `create_skill`, which has `required: ["name",
 * "description", "body"]`) loses that property entry while the `required`
 * array still references it, producing an invalid schema and a 400 from
 * strict providers like OpenRouter/Azure.
 *
 * Property-name containers in JSON Schema are: `properties`,
 * `patternProperties`, `dependentSchemas`, `definitions`,
 * `$defs`, `oneOf`, `anyOf`, `allOf`, and the element type of `prefixItems`
 * / `items` (when items is an array of schemas — uncommon, treated the
 * same as the object form).
 */
const PROPERTY_NAME_CONTAINERS = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  'definitions',
  '$defs',
]);

function stripDescriptions(obj: unknown): unknown {
  return stripDescriptionsImpl(obj, null);
}

function stripDescriptionsImpl(obj: unknown, parentKey: string | null): unknown {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) return obj.map((v) => stripDescriptionsImpl(v, null));
  if (typeof obj === 'object') {
    const record = obj as Record<string, unknown>;
    // When the parent container maps property *names* to schemas, every
    // direct child of this object is itself a property declaration; in
    // particular, a child literally named `description` is a user-defined
    // property entry, not an annotation, and must be preserved.
    const childrenArePropertyNames = parentKey !== null && PROPERTY_NAME_CONTAINERS.has(parentKey);
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (key === 'description' && !childrenArePropertyNames) continue;
      result[key] = stripDescriptionsImpl(value, key);
    }
    return result;
  }
  return obj;
}

// ── Message / input mapping ────────────────────────────────────────────────

/**
 * Build the Responses API input content array for a user message.
 * Text stays as a simple string when there are no images; otherwise it is
 * emitted as a multi-part array containing text and one `input_image` per
 * attached image.
 */
function buildUserContent(
  message: ChatMessage
):
  | string
  | Array<
      | { type: 'input_text'; text: string }
      | { type: 'input_image'; image_url: string; detail: 'auto' }
    > {
  if (!message.images || message.images.length === 0) {
    return message.content;
  }

  const parts: Array<
    | { type: 'input_text'; text: string }
    | { type: 'input_image'; image_url: string; detail: 'auto' }
  > = [{ type: 'input_text', text: message.content }];

  for (const imageBase64 of message.images) {
    const mimeType = detectImageMimeTypeFromBase64(imageBase64);
    parts.push({
      type: 'input_image',
      image_url: `data:${mimeType};base64,${imageBase64}`,
      detail: 'auto',
    });
  }

  return parts;
}

/**
 * Build the `output` of a `function_call_output` item: the tool result's
 * text, plus any media the tool returned.
 *
 * WHY the media rides in the output and not in a separate message: the
 * Responses API's `function_call_output.output` may be a LIST of
 * `input_text` / `input_image` parts instead of a plain string, and that
 * is the only way a model can see an image a tool produced. The Chat
 * Completions `role: "tool"` message cannot carry one, and a plain string
 * cannot either — which is why an image attached to a tool result used
 * to be dropped on this provider and the model was told the image was
 * attached while it never saw it.
 *
 * The parts are `input_text` first, then one `input_image` per image, in
 * the order the tool returned them. `detail` is left out: it is optional
 * and defaults to `auto`, and the documented example omits it.
 *
 * `includeToolMedia` false sends the text alone — the shape every
 * provider accepts, used when an endpoint has rejected the multimodal
 * form (see `services/toolMediaCache.ts`).
 */
function buildToolOutput(
  message: ChatMessage,
  includeToolMedia: boolean
): ResponseInputItem.FunctionCallOutput['output'] {
  const text = message.content || '';
  if (!includeToolMedia || !message.images || message.images.length === 0) {
    return text;
  }
  const parts: ResponseFunctionCallOutputItemList = [{ type: 'input_text', text }];
  for (const imageBase64 of message.images) {
    const mimeType = detectImageMimeTypeFromBase64(imageBase64);
    parts.push({
      type: 'input_image',
      image_url: `data:${mimeType};base64,${imageBase64}`,
    });
  }
  return parts;
}

/**
 * The same request with the media every tool result carried removed: each
 * `function_call_output` whose output is a content list goes back to
 * being the plain text it wrapped.
 *
 * Returns null when the request carried no tool media, so the caller can
 * tell "nothing to strip" from "stripped".
 */
function stripToolMediaFromPayload(
  payload: ResponseCreateParamsBase
): ResponseCreateParamsBase | null {
  const input = payload.input;
  if (!Array.isArray(input)) {
    return null;
  }
  let changed = false;
  const nextInput: ResponseInputItem[] = input.map((item) => {
    if (item.type !== 'function_call_output') {
      return item;
    }
    const output = item.output;
    if (!Array.isArray(output)) {
      return item;
    }
    changed = true;
    const text = output
      .filter((part): part is ResponseInputTextContent => part.type === 'input_text')
      .map((part) => part.text)
      .join('\n');
    return { ...item, output: text };
  });
  if (!changed) {
    return null;
  }
  return { ...payload, input: nextInput };
}

/**
 * Synthetic fallback identifier used when the upstream model does not
 * supply a real `id` on a tool_call or a real `tool_call_id` on its
 * matching tool result. The two endpoints of a tool-call round trip
 * MUST agree on this string — Responses-API gateways (e.g. Airia)
 * reject a request with "No tool output found for function call
 * call_fallback_N" when the function_call item's `call_id` does not
 * match any function_call_output item.
 *
 * The ID encodes the originating assistant's index in the conversation
 * and the position within that assistant's `tool_calls` array, so the
 * same synthetic ID is derivable from either side of the pairing.
 *
 * Exported for unit tests in tests/tool-call-fallback-ids.test.mjs.
 */
export function toolCallFallbackId(assistantIdx: number, tcIndex: number): string {
  return `call_fallback_${assistantIdx}_${tcIndex}`;
}

/**
 * Walk backward from `toolIdx` to find the assistant message that issued
 * the tool calls whose results follow it. Skips over consecutive `tool`
 * messages — parallel tool calls land in a contiguous block of tool-role
 * messages, and only the *first* one is immediately adjacent to its
 * assistant. Stops at the first non-tool, non-assistant role (e.g. user)
 * which signals a true orphan with no assistant.
 *
 * Returns the assistant's index AND its tool_calls array so callers
 * don't have to walk the message array twice and can't disagree about
 * what "the originating assistant" means.
 */
function findOriginatingAssistant(
  messages: ChatMessage[],
  toolIdx: number
): { idx: number; toolCalls: NonNullable<ChatMessage['tool_calls']> } | undefined {
  let j = toolIdx - 1;
  while (j >= 0) {
    const candidate = messages[j];
    if (!candidate) return undefined;
    if (candidate.role === 'assistant') {
      const toolCalls = candidate.tool_calls;
      if (toolCalls && toolCalls.length > 0) {
        return { idx: j, toolCalls };
      }
      return undefined;
    }
    if (candidate.role !== 'tool') return undefined;
    j -= 1;
  }
  return undefined;
}

/**
 * Convert the app's internal ChatMessage array into the Responses API
 * input items format.
 *
 * System messages are collected into the `instructions` string (returned
 * separately). User/assistant messages become EasyInputMessage items.
 * Tool calls from the assistant become ResponseFunctionToolCall items.
 * Tool results become FunctionCallOutput items.
 *
 * `includeToolMedia` says whether a tool result may carry its media
 * (images) in the output. It is false for an endpoint that has rejected
 * that shape — see `services/toolMediaCache.ts`.
 *
 * Exported for unit tests in tests/tool-call-fallback-ids.test.mjs.
 */
export function toResponseInputItems(
  messages: ChatMessage[],
  includeToolMedia = true
): {
  instructions: string | null;
  input: ResponseInputItem[];
} {
  const instructions: string[] = [];
  const input: ResponseInputItem[] = [];

  debugLog.messageArraySummary('toResponseInputItems: input', messages);

  for (const [i, msg] of messages.entries()) {
    if (!msg) continue;

    if (msg.role === 'system') {
      instructions.push(msg.content);
      continue;
    }

    if (msg.role === 'user') {
      const content = buildUserContent(msg);
      const item: EasyInputMessage = {
        role: 'user',
        content,
        type: 'message',
      };
      input.push(item as ResponseInputItem);
      continue;
    }

    if (msg.role === 'assistant') {
      // Assistant message text content. Skip the text message entirely if this
      // turn is tool-call-only — emitting an empty assistant text message
      // before a function_call item can confuse upstream gateways (some
      // require every function_call to be paired with a real message and may
      // reject empty assistants as malformed).
      const hasToolCalls = !!msg.tool_calls && msg.tool_calls.length > 0;
      const textContent = hasToolCalls && !msg.content?.trim() ? '' : msg.content || '';

      if (textContent) {
        const assistantItem: EasyInputMessage = {
          role: 'assistant',
          content: textContent,
          type: 'message',
        };
        input.push(assistantItem as ResponseInputItem);
      }

      // Tool calls from this assistant. The synthetic fallback ID is
      // keyed on the assistant's index in the conversation AND its
      // position within this assistant's tool_calls array, so the
      // matching tool result (which derives the same ID via
      // `findOriginatingAssistant`) lands on the same string.
      if (msg.tool_calls) {
        for (const [tcIndex, tc] of msg.tool_calls.entries()) {
          const toolCallItem: ResponseFunctionToolCall = {
            call_id: tc.id || toolCallFallbackId(i, tcIndex),
            name: tc.function.name,
            arguments: JSON.stringify(tc.function.arguments),
            type: 'function_call',
            status: 'completed',
          };
          input.push(toolCallItem);
        }
      }
      continue;
    }

    if (msg.role === 'tool') {
      const origin = findOriginatingAssistant(messages, i);

      if (!origin) {
        // Orphaned tool message — no assistant above us issued tool
        // calls. Convert to a user message so the gateway still sees
        // the content rather than a dangling reference.
        debugLog.toolMessage({
          layer: 'adapter',
          action: 'convert',
          messageIndex: i,
          role: 'tool',
          hasToolCallId: !!msg.tool_call_id,
          tool_call_id: msg.tool_call_id ?? null,
          precedingAssistantToolCalls: 0,
          contentPreview: msg.content || '',
          reason: 'orphan',
        });
        const item: EasyInputMessage = {
          role: 'user',
          content: msg.content || '',
          type: 'message',
        };
        input.push(item as ResponseInputItem);
        continue;
      }

      // Resolve the call_id for this tool result.
      // - If the upstream gave us a real `tool_call_id`, trust it (it
      //   matches the upstream `tc.id` on the originating assistant's
      //   tool_calls[i]).
      // - If the upstream's tool_call_id is missing or empty AND the
      //   originating assistant's matching `tc.id` is also empty, both
      //   sides will fall back to `toolCallFallbackId(...)`. The
      //   pairing key is the *position* of this tool message within
      //   the contiguous tool-message block following the assistant.
      // - If only the upstream's `tc.id` is real but the result is
      //   missing the tool_call_id, prefer the upstream tc.id from the
      //   matching position — the wire name still has to match.
      let callId: string;
      if (msg.tool_call_id) {
        callId = msg.tool_call_id;
      } else {
        const { idx: assistantIdx, toolCalls } = origin;
        // Position within the originating assistant's tool_calls
        // array, derived by counting how many `tool` messages come
        // strictly between the assistant and this one. The walk
        // intentionally starts at `assistantIdx + 1` (NOT `i - 1`) so
        // it correctly counts the earlier tool messages in a
        // parallel-call block, not just the single message immediately
        // before us.
        let precedingToolCount = 0;
        for (let k = assistantIdx + 1; k < i; k++) {
          if (messages[k]?.role === 'tool') precedingToolCount++;
        }
        const tcIndex = Math.min(precedingToolCount, toolCalls.length - 1);
        callId = toolCalls[tcIndex]?.id || toolCallFallbackId(assistantIdx, tcIndex);
      }
      const toolOutput: ResponseInputItem.FunctionCallOutput = {
        call_id: callId,
        output: buildToolOutput(msg, includeToolMedia),
        type: 'function_call_output',
      };
      input.push(toolOutput);
    }
  }

  const result = {
    instructions: instructions.length > 0 ? instructions.join('\n\n') : null,
    input,
  };

  debugLog.messageArraySummary(
    'toResponseInputItems: output items',
    input as unknown as ChatMessage[]
  );
  return result;
}

// ── Tool mapping ───────────────────────────────────────────────────────────

function toResponseTools(tools: ChatParams['tools']): FunctionTool[] | undefined {
  if (!tools || tools.length === 0) return undefined;

  return tools.map((tool) => {
    const strippedParams = stripDescriptions(tool.function.parameters) as Record<string, unknown>;
    return {
      type: 'function' as const,
      name: tool.function.name,
      description: tool.function.description || '',
      parameters: strippedParams,
      strict: false,
    };
  });
}

// ── Response mapping ───────────────────────────────────────────────────────

/**
 * Extract the text content from a ResponseOutputMessage.
 */
function extractMessageText(outputMessage: ResponseOutputMessage): string {
  if (!outputMessage.content || outputMessage.content.length === 0) return '';
  // Concatenate all text parts (skip refusals).
  return outputMessage.content
    .filter((part) => part.type === 'output_text')
    .map((part) => (part as { text: string }).text)
    .join('');
}

/**
 * Extract reasoning text from a ResponseReasoningItem.
 *
 * A reasoning item carries the reasoning in up to three places:
 *
 * - `summary[]` — a SUMMARY of the reasoning (`summary_text` parts), which
 *   is what `reasoning.summary: 'auto'` asks the provider for;
 * - `content[]` — the RAW reasoning text (`reasoning_text` parts);
 * - `encrypted_content` — the encrypted form, which is not text at all and
 *   is never displayed.
 *
 * The summary is preferred when it is there: it is the shorter,
 * model-authored digest. But the raw content is the fallback, and it is
 * NOT a rare case — the STREAMING path has always handled it, via
 * `response.reasoning_text.delta`, while the non-streaming path read the
 * summary and nothing else. A provider that returns only the raw reasoning
 * therefore lost its reasoning entirely on the non-streaming path: the
 * model reasoned, the tokens were billed, and the UI showed nothing.
 */
export function extractReasoningText(reasoningItem: ResponseReasoningItem): string {
  const summary = reasoningItem.summary;
  if (summary && summary.length > 0) {
    const text = summary.map((s) => s.text).join('');
    if (text) return text;
  }
  const content = reasoningItem.content;
  if (content && content.length > 0) {
    return content.map((c) => c.text).join('');
  }
  return '';
}

/**
 * Map a non-streaming Response to the app's ChatApiResponse format.
 */
function toChatApiResponse(response: Response): ChatApiResponse {
  let content = '';
  let thinking = '';
  const toolCalls: ToolCall[] = [];

  for (const item of response.output) {
    switch (item.type) {
      case 'message': {
        content = extractMessageText(item as ResponseOutputMessage);
        break;
      }
      case 'reasoning': {
        thinking = extractReasoningText(item as ResponseReasoningItem);
        break;
      }
      case 'function_call': {
        const fc = item as ResponseFunctionToolCall;
        let parsedArgs: Record<string, unknown>;
        try {
          parsedArgs = JSON.parse(fc.arguments) as Record<string, unknown>;
        } catch {
          parsedArgs = {};
        }
        toolCalls.push({
          id: fc.call_id,
          function: {
            name: fc.name,
            arguments: parsedArgs,
          },
        });
        break;
      }
    }
  }

  const doneReason = doneReasonOf(response);

  return {
    model: response.model,
    created_at: new Date(
      (response.created_at ?? Math.floor(Date.now() / 1000)) * 1000
    ).toISOString(),
    done: true,
    ...(doneReason ? { done_reason: doneReason } : {}),
    message: {
      role: 'assistant',
      content,
      ...(thinking ? { thinking } : {}),
      ...(toolCalls.length > 0
        ? { tool_calls: toolCalls as unknown as [ToolCall, ...ToolCall[]] }
        : {}),
    },
    ...(response.usage
      ? {
          prompt_eval_count: response.usage.input_tokens,
          eval_count: response.usage.output_tokens,
        }
      : {}),
  };
}

// ── Streaming ──────────────────────────────────────────────────────────────

/**
 * Accumulator for streaming tool call fragments.
 */
interface PartialToolCall {
  call_id?: string;
  name?: string;
  arguments: string;
}

/**
 * The diagnostic context the streaming path carries, so a dropped tool
 * call can be traced back to the request that produced it.
 */
interface ToolCallDiagnosticContext {
  requestId?: string | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  baseUrl?: string | undefined;
}

/**
 * Finalize accumulated tool call fragments into ToolCall[].
 *
 * A fragment that arrived WITHOUT a call id or WITHOUT a name cannot be
 * turned into a tool call, so it has to be dropped — but it used to be
 * dropped SILENTLY. The model had asked for a tool, and the turn carried
 * on as if it had not.
 *
 * That is not a rare path. The SDK's `ResponseFunctionCallArgumentsDeltaEvent`
 * carries only `delta`, `item_id` and `output_index` — no `call_id`, no
 * `name` — so on a spec-compliant server the identity arrives only via
 * `response.output_item.done`. A provider that sends the argument deltas
 * but not that event loses EVERY tool call it made, invisibly: the turn
 * completes with no tool call and no error.
 *
 * Each drop is now recorded as a `tool_call_dropped` diagnostic, naming
 * what was missing.
 */
export function finalizeToolCalls(
  accumulator: Map<number, PartialToolCall>,
  diagnostic?: ToolCallDiagnosticContext
): ToolCall[] | undefined {
  if (accumulator.size === 0) return undefined;

  const calls: ToolCall[] = [];
  const sortedIndices = [...accumulator.keys()].sort((a, b) => a - b);

  for (const index of sortedIndices) {
    const partial = accumulator.get(index)!;
    if (!partial.call_id || !partial.name) {
      debugLog.diagnostic({
        layer: 'adapter',
        phase: 'tool_call_dropped',
        ...diagnostic,
        outputIndex: index,
        missingCallId: !partial.call_id,
        missingName: !partial.name,
        receivedArgumentChars: partial.arguments.length,
        result: 'discarded',
      });
      continue;
    }

    let parsedArgs: Record<string, unknown>;
    try {
      parsedArgs = JSON.parse(partial.arguments) as Record<string, unknown>;
    } catch {
      parsedArgs = {};
    }

    calls.push({
      id: partial.call_id,
      function: {
        name: partial.name,
        arguments: parsedArgs,
      },
    });
  }

  return calls.length > 0 ? (calls as unknown as [ToolCall, ...ToolCall[]]) : undefined;
}

/**
 * A response's status as the `done_reason` the app reads, which is Ollama's
 * vocabulary: a reply cut by the output limit is `length` (the Responses API
 * calls it `max_output_tokens`). Another incomplete reason is passed through.
 */
function doneReasonOf(response: Response): string | undefined {
  switch (response.status) {
    case 'completed': {
      return 'stop';
    }
    case 'incomplete': {
      const reason = response.incomplete_details?.reason;
      return !reason || reason === 'max_output_tokens' ? 'length' : reason;
    }
    case 'failed': {
      return 'error';
    }
    default: {
      return undefined;
    }
  }
}

/**
 * Iterate over a stream of ResponseStreamEvent and yield ChatApiResponse chunks.
 */
async function* streamResponseEvents(
  stream: Stream<ResponseStreamEvent>,
  diagnostic?: {
    requestId?: string | undefined;
    provider?: string | undefined;
    model?: string | undefined;
    baseUrl?: string | undefined;
  }
): AsyncGenerator<ChatApiResponse> {
  const toolCallAccumulator = new Map<number, PartialToolCall>();
  const streamStartedAt = Date.now();
  let eventCount = 0;
  let lastEventAt = streamStartedAt;
  let sawFirstEvent = false;
  debugLog.diagnostic({
    layer: 'adapter',
    phase: 'model_request_start',
    ...diagnostic,
    result: 'stream_opened',
  });
  let finalResponse: Response | null = null;
  let yieldedAnyChunk = false;
  let hasReasoningDeltas = false;

  for await (const event of stream) {
    const now = Date.now();
    eventCount += 1;
    if (!sawFirstEvent) {
      sawFirstEvent = true;
      debugLog.diagnostic({
        layer: 'adapter',
        phase: 'model_first_chunk',
        ...diagnostic,
        elapsedMs: now - streamStartedAt,
      });
    }
    lastEventAt = now;
    switch (event.type) {
      case 'response.output_text.delta': {
        const delta = (event as { delta: string }).delta;
        yieldedAnyChunk = true;
        yield {
          model: '',
          created_at: new Date().toISOString(),
          done: false,
          message: {
            role: 'assistant',
            content: delta,
          },
        };
        break;
      }

      // The API emits either raw reasoning deltas or visible summary deltas
      // depending on the provider. Accumulate both as thinking text.
      case 'response.reasoning_text.delta':
      case 'response.reasoning_summary_text.delta': {
        const delta = (event as { delta: string }).delta;
        hasReasoningDeltas = true;
        yieldedAnyChunk = true;
        yield {
          model: '',
          created_at: new Date().toISOString(),
          done: false,
          message: {
            role: 'assistant',
            content: '',
            thinking: delta,
          },
        };
        break;
      }

      // Some providers emit completed summary parts instead of (or in addition
      // to) deltas. Treat them the same as thinking text.
      // When deltas have already been received, skip the summary part to avoid
      // double-accumulating the same reasoning text.
      case 'response.reasoning_summary_part.added': {
        if (hasReasoningDeltas) break;
        const part = (event as { part?: { type: string; text?: string } }).part;
        if (part?.type === 'summary_text' && part.text) {
          yieldedAnyChunk = true;
          yield {
            model: '',
            created_at: new Date().toISOString(),
            done: false,
            message: {
              role: 'assistant',
              content: '',
              thinking: part.text,
            },
          };
        }
        break;
      }

      case 'response.function_call_arguments.delta': {
        const fcEvent = event as {
          delta: string;
          output_index: number;
          call_id?: string;
          name?: string;
        };
        const index = fcEvent.output_index;
        let entry = toolCallAccumulator.get(index);
        if (!entry) {
          entry = { arguments: '' };
          toolCallAccumulator.set(index, entry);
        }
        if (fcEvent.call_id) entry.call_id = fcEvent.call_id;
        if (fcEvent.name) entry.name = fcEvent.name;
        entry.arguments += fcEvent.delta;
        break;
      }

      case 'response.output_item.done': {
        // When a function_call item is done, we may have the full arguments.
        const itemDone = event as { item: ResponseOutputItem; output_index: number };
        if (itemDone.item.type === 'function_call') {
          const fc = itemDone.item as ResponseFunctionToolCall;
          const index = itemDone.output_index;
          let entry = toolCallAccumulator.get(index);
          if (!entry) {
            entry = { arguments: '' };
            toolCallAccumulator.set(index, entry);
          }
          if (fc.call_id) entry.call_id = fc.call_id;
          if (fc.name) entry.name = fc.name;
          if (fc.arguments) entry.arguments = fc.arguments;
        }
        break;
      }

      // All three end the stream with the final response. A reply cut by the
      // output limit arrives as `response.incomplete`, not `.completed`.
      case 'response.completed':
      case 'response.incomplete':
      case 'response.failed': {
        const completedEvent = event as { response: Response };
        finalResponse = completedEvent.response;
        break;
      }

      // Reasoning part completed — no delta to process, just a signal that
      // the reasoning text block has finished. `reasoning_summary_part.done`
      // carries the same `part.text` already delivered by its `.added`
      // sibling, so it's also a no-op (mirrors the `.added` skip path above).
      case 'response.reasoning_text.done':
      case 'response.reasoning_summary_text.done':
      case 'response.reasoning_summary_part.done': {
        break;
      }

      default: {
        if (
          typeof (event as { type?: string }).type === 'string' &&
          (event as { type?: string }).type!.includes('reasoning')
        ) {
          // Routed through debugLog rather than console.warn: a provider
          // that sends a reasoning event this adapter does not handle does
          // so on EVERY turn, and an unconditional console write on a hot
          // path is noise that hides the messages that matter.
          debugLog.debug('openai_adapter_unhandled_event', {
            layer: 'adapter',
            provider: 'openai-compatible',
            requestId: diagnostic?.requestId,
            model: diagnostic?.model,
            eventType: (event as { type?: string }).type,
            eventPreview: JSON.stringify(event).slice(0, 200),
          });
        }
        break;
      }
    }
  }

  debugLog.diagnostic({
    layer: 'adapter',
    phase: 'model_complete',
    ...diagnostic,
    elapsedMs: Date.now() - streamStartedAt,
    sinceLastChunkMs: Date.now() - lastEventAt,
    chunkCount: eventCount,
    result: sawFirstEvent ? 'streamed' : 'no_events',
  });

  if (!yieldedAnyChunk && finalResponse) {
    const mapped = toChatApiResponse(finalResponse);
    yield mapped;
    return;
  }

  // Yield the final done chunk with usage and metadata only.
  // Content and thinking are NOT included — they were already streamed
  // piece-by-piece via delta events, and the consumer appends every chunk's
  // content/thinking to its own accumulators. Re-sending the full text here
  // would double everything in the final output.
  //
  // The chunk is emitted even when `finalResponse` is null, i.e. the upstream
  // stream ended without a `response.completed` event. Streamed tool calls are
  // only surfaced on this terminal chunk (via finalizeToolCalls), so dropping
  // it in that case would silently lose every tool call the model already
  // produced, plus the terminal done signal the route needs to finalize.
  const toolCalls = finalizeToolCalls(toolCallAccumulator, diagnostic);
  const doneReason = finalResponse ? doneReasonOf(finalResponse) : undefined;

  yield {
    model: finalResponse?.model ?? '',
    created_at: new Date(
      (finalResponse?.created_at ?? Math.floor(Date.now() / 1000)) * 1000
    ).toISOString(),
    done: true,
    ...(doneReason ? { done_reason: doneReason } : {}),
    message: {
      role: 'assistant',
      content: '',
      ...(toolCalls && toolCalls.length > 0
        ? { tool_calls: toolCalls as unknown as [ToolCall, ...ToolCall[]] }
        : {}),
    },
    ...(finalResponse?.usage
      ? {
          prompt_eval_count: finalResponse.usage.input_tokens,
          eval_count: finalResponse.usage.output_tokens,
        }
      : {}),
  };
}

// ── API methods ────────────────────────────────────────────────────────────

async function fetchOpenAICompatibleModels(ctx: LlmRequestContext): Promise<LlmModel[]> {
  const client = buildAxiosClient(ctx);
  const response = await client.get<{
    object: string;
    data: Array<{
      id: string;
      object: string;
      created: number;
      owned_by: string;
      [key: string]: unknown;
    }>;
  }>(`${ctx.baseUrl.replace(/\/+$/, '')}/v1/models`);
  return (response.data.data ?? []).map((model) => {
    const { id, object: _object, created: _created, owned_by, name: displayName, ...extra } = model;
    return {
      name: id,
      model: id,
      displayName: typeof displayName === 'string' ? displayName : id,
      details: {
        ...(owned_by ? { parent_model: owned_by } : {}),
      },
      ...extra,
    };
  });
}

/** How long the llama.cpp `/props` request may take. */
const LLAMA_CPP_PROPS_TIMEOUT_MS = 10_000;

/**
 * The `chat_template_caps` of a model on a llama.cpp server. `autoload=false`
 * keeps a router from loading the model in order to answer.
 */
export async function fetchLlamaCppChatTemplateCaps(
  ctx: LlmRequestContext,
  modelName: string
): Promise<unknown> {
  const response = await buildAxiosClient(ctx).get<{ chat_template_caps?: unknown }>(
    `${ctx.baseUrl.replace(/\/+$/, '')}/props`,
    {
      params: { model: modelName, autoload: false },
      timeout: LLAMA_CPP_PROPS_TIMEOUT_MS,
    }
  );
  return response.data.chat_template_caps;
}

async function fetchOpenAICompatibleModelInfo(
  ctx: LlmRequestContext,
  modelName: string,
  preFetchedModels?: LlmModel[]
): Promise<LlmModelInfo> {
  // The OpenAI-compatible /v1/models endpoint has no per-model info endpoint
  // (unlike Ollama's /api/show), so the only way to surface per-model
  // metadata is to look it up in the list response. When the caller already
  // has the list — as the /api/models route does, which fetches the list
  // once and then iterates every entry — re-fetching it once per model
  // turns a single /api/models request into N upstream round-trips and
  // pushes a 179-model provider from <1s to ~78s. Pass the list through
  // and skip the redundant network call. Callers that don't already have
  // the list fall back to the original behaviour.
  const models = preFetchedModels ?? (await fetchOpenAICompatibleModels(ctx));
  const foundModel = models.find((model) => model.name === modelName);
  return {
    model_info: {
      model: modelName,
      ...(foundModel
        ? Object.fromEntries(
            Object.entries(foundModel).filter(([k]) => k !== 'name' && k !== 'model')
          )
        : {}),
    },
    details: {
      ...(foundModel?.details?.parent_model
        ? { parent_model: foundModel.details.parent_model }
        : {}),
    },
  };
}

/**
 * Fetch the upstream metadata's `supported_parameters` list for a
 * single openai-compatible model. OpenRouter returns this on every
 * entry of `/v1/models`; most other openai-compatible providers do
 * not expose it (so this probe is a no-op fallback for them).
 *
 * The probe is best-effort: any network or parse error returns
 * `undefined` so the caller can fall through to the cache/provider
 * default. We deliberately do NOT throw — the chat route resolves
 * the verdict through `resolveSamplingParamSupportMap`, which is
 * defensive about failed probes (preserves any existing cached
 * verdict; falls through to the provider default if no cache exists).
 */
async function fetchOpenAICompatibleSamplingParamSupport(
  ctx: LlmRequestContext,
  modelName: string
): Promise<SamplingParamSupportMap | undefined> {
  const client = buildAxiosClient(ctx);
  try {
    // OpenRouter returns `supported_parameters` as part of the model
    // entry on `/v1/models`. Other openai-compatible providers ignore
    // the field; missing entries are treated as "unknown" by the
    // cache layer. We scan the list (rather than hitting a per-model
    // endpoint) because OpenRouter has no per-model `/v1/models/{id}`
    // endpoint and other providers typically don't either.
    const response = await client.get<{
      data?: Array<{
        id?: string;
        supported_parameters?: string[];
        [key: string]: unknown;
      }>;
    }>(`${ctx.baseUrl.replace(/\/+$/, '')}/v1/models`);
    const entry = (response.data.data ?? []).find((m) => m.id === modelName);
    if (!entry || !Array.isArray(entry.supported_parameters)) {
      return undefined;
    }
    const supported = new Set(entry.supported_parameters.map((p) => String(p).toLowerCase()));
    const map: SamplingParamSupportMap = {};
    for (const param of SUPPORTED_SAMPLING_PARAMS) {
      if (supported.has(param)) {
        map[param] = true;
      }
    }
    return map;
  } catch {
    return undefined;
  }
}

// ── Chat ───────────────────────────────────────────────────────────────────

/**
 * The standard sampling-parameter names the openai-compatible adapter
 * materializes onto outgoing request payloads. Treated as a registry —
 * adding a new entry here is automatically consulted at request-build
 * time, with no other changes required. Order does not affect
 * behavior.
 *
 * This is the vocabulary of what a MODEL may support. It is NOT the set
 * the endpoint accepts — see `RESPONSES_SAMPLING_PARAMS` below.
 */
const SUPPORTED_SAMPLING_PARAMS: readonly SamplingParamName[] = [
  'temperature',
  'top_p',
  'frequency_penalty',
  'presence_penalty',
  'seed',
  'stop',
  'logit_bias',
];

/**
 * The sampling parameters the RESPONSES API accepts.
 *
 * `SUPPORTED_SAMPLING_PARAMS` is what a model may support; this is what
 * the ENDPOINT accepts. They are not the same set. `ResponseCreateParamsBase`
 * (openai 6.49.0, `node_modules/openai/resources/responses/responses.d.ts`)
 * defines `temperature` and `top_p` — and NOT `seed`, `stop`,
 * `frequency_penalty`, `presence_penalty` or `logit_bias`.
 *
 * The five unsupported names used to be written onto the payload anyway,
 * hidden by the `as Record<string, unknown>` cast in
 * `applySupportedSamplingParams`. The per-parameter support cache could
 * eventually learn to drop them, but only after a provider had answered
 * 400 and the message matched one of its patterns — so until that
 * happened, the Responses path sent fields the endpoint does not define.
 *
 * The Chat Completions endpoint DOES accept all of them; see
 * `docs/OPENAI_CHAT_COMPLETIONS_PLAN.md`.
 */
export const RESPONSES_SAMPLING_PARAMS: readonly SamplingParamName[] = ['temperature', 'top_p'];

/**
 * Materialize `options.*` sampling fields onto the outgoing payload,
 * skipping any field that the per-parameter cache marked unsupported
 * for the active model. Undefined options and unknown verdicts flow
 * through as the wire default.
 *
 * `allowed` is the set the ENDPOINT accepts — deliberately required, not
 * defaulted, so a call site cannot fall back to sending the full
 * vocabulary to an endpoint that defines only part of it.
 */
export function applySupportedSamplingParams(
  payload: ResponseCreateParamsBase,
  options: ChatParams['options'],
  supportMap: ChatParams['samplingParamSupport'],
  allowed: readonly SamplingParamName[]
): void {
  if (!options) return;
  for (const param of allowed) {
    const value = options[param];
    if (value === undefined) continue;
    const verdict = supportMap?.[param];
    if (verdict && verdict.state === 'unsupported') continue;
    // The cache layer types `samplingParamSupport` as a permissive
    // Record<string, …> so we can extend the registry without a
    // round-trip to every callsite; the per-field cast below mirrors
    // the existing `params.options.temperature as number` pattern.
    (payload as Record<string, unknown>)[param] = value;
  }
}

/**
 * Resolve the sampling-param support map to actually build the payload
 * with. Prefers a verdict the caller already resolved (the chat route's
 * `resolveSamplingParamSupportMap`, which can consult a live probe);
 * otherwise falls back to a synchronous cache peek so every OTHER caller
 * of this adapter — sub-agents, prompt-loop judge/critic, compaction,
 * title generation — still benefits from anything already discovered
 * unsupported for this (baseUrl, provider, model), without having to
 * know the cache exists or thread anything through themselves.
 */
function resolveEffectiveSamplingParamSupport(
  ctx: LlmRequestContext,
  params: ChatParams
): NonNullable<ChatParams['samplingParamSupport']> {
  if (params.samplingParamSupport) return params.samplingParamSupport;
  return peekSamplingParamSupportMap(
    ctx.baseUrl,
    ctx.provider ?? 'openai-compatible',
    params.model
  );
}

/**
 * Inspect a failed request for an "unsupported sampling parameter"
 * signal and, when found, teach the cache immediately — regardless of
 * which caller made the request. This is the reactive half of the fix:
 * `resolveEffectiveSamplingParamSupport` above only helps once a
 * verdict exists; this is what creates that verdict from the very first
 * rejection, so the very next call (from ANY caller) omits the field.
 *
 * Mirrors the chat route's own reactive-discovery block (the route's
 * copy stays in place as a safety net and to drive its SSE
 * `sampling_param_unsupported` status event for the UI); recording the
 * same verdict twice is harmless — it just refreshes the cache TTL.
 */
function recordUnsupportedParamIfDiscovered(
  ctx: LlmRequestContext,
  model: string,
  err: unknown
): void {
  if (!(err instanceof OpenAI.APIError)) return;
  const upstream = pickUpstreamError(err);
  const candidate =
    parseUnsupportedParamFromError(upstream.upstreamMessage ?? '') ??
    parseUnsupportedParamFromError(err.message ?? '');
  if (candidate && isKnownSamplingParam(candidate)) {
    recordDiscoveredUnsupportedParam(
      ctx.baseUrl,
      model,
      candidate,
      ctx.provider ?? 'openai-compatible'
    );
  }
}

/** What a re-issue without sampling parameters produced. */
export interface SamplingRetryResult<T> {
  result: T;
}

/** What a re-issue without the tool media produced. */
export interface ToolMediaRetryResult<T> {
  result: T;
}

/**
 * The payload without the sampling parameters the provider may reject
 * (`temperature`, `top_p`), or null when it carries none.
 */
function withoutSamplingParams(payload: ResponseCreateParamsBase): ResponseCreateParamsBase | null {
  const sent = payload as Record<string, unknown>;
  const present = RESPONSES_SAMPLING_PARAMS.filter((param) => sent[param] !== undefined);
  if (present.length === 0) {
    return null;
  }
  const stripped: Record<string, unknown> = { ...sent };
  for (const param of present) {
    delete stripped[param];
  }
  return stripped as ResponseCreateParamsBase;
}

/**
 * Whether a tool result's media may be sent to this endpoint in the
 * multimodal `function_call_output` form.
 *
 * Optimistic by default: the media is sent, and a 400 teaches the cache
 * that this endpoint does not take it (see `services/toolMediaCache.ts`).
 */
function toolMediaAllowed(ctx: LlmRequestContext, model: string): boolean {
  return (
    resolveToolMediaSupport(ctx.baseUrl, model, ctx.provider ?? 'openai-compatible') === 'supported'
  );
}

/**
 * Re-issue a request that the provider answered with HTTP 400, WITHOUT the
 * media a tool result carried, and learn from the outcome.
 *
 * WHY: not every OpenAI-compatible endpoint accepts the multimodal
 * `function_call_output` form. Some answer HTTP 400 to it (SGLang's
 * Responses API does, on a build that validates the output parts), and
 * some drop the parts silently. The request is therefore re-issued once
 * with the tool result as its text alone — which every provider accepts.
 *
 * The sampling parameters go with it: this runs only after the
 * sampling-only retry has already failed, so keeping them would just
 * re-trigger that same failure.
 *
 * It acts only when the request actually carried tool media, the failure
 * is a 400, and the message is not a context-limit one (re-sending a very
 * large request that is over the window would just double the cost). It
 * sends ONE retry. If the retry also fails, nothing is learned and the
 * caller throws the ORIGINAL error.
 *
 * @returns the retry's result, or `null` when no retry applied or it failed.
 */
async function retryWithoutToolMedia<T>(
  ctx: LlmRequestContext,
  model: string,
  payload: ResponseCreateParamsBase,
  err: unknown,
  signal: AbortSignal | undefined,
  send: (payload: ResponseCreateParamsBase) => Promise<T>
): Promise<ToolMediaRetryResult<T> | null> {
  if (!(err instanceof OpenAI.APIError) || err.status !== 400 || signal?.aborted) {
    return null;
  }
  const base = withoutSamplingParams(payload) ?? payload;
  const stripped = stripToolMediaFromPayload(base);
  if (!stripped) {
    // The request carried no tool media, so the media cannot be the cause.
    return null;
  }
  const upstream = pickUpstreamError(err);
  const message = upstream.upstreamMessage ?? err.message ?? '';
  if (classifyContextLimitError(message).kind !== 'none') {
    return null;
  }

  let result: T;
  try {
    result = await send(stripped);
  } catch {
    return null;
  }

  // The re-issue without the media worked, so the media was what the
  // provider rejected. Remember it: the next request leaves the media out
  // from the start and does not pay the 400 again.
  recordDiscoveredNoToolMedia(ctx.baseUrl, model, ctx.provider ?? 'openai-compatible');
  debugLog.diagnostic({
    layer: 'adapter',
    phase: 'tool_media_retry',
    requestId: ctx.requestId,
    model,
    baseUrl: ctx.baseUrl,
    result: 'media_omitted',
  });
  return { result };
}

/**
 * Re-issue a request that the provider answered with HTTP 400, WITHOUT its
 * sampling parameters (`temperature`, `top_p`), and learn from the outcome.
 *
 * WHY: `recordUnsupportedParamIfDiscovered` only learns when the 400 NAMES the
 * parameter. Airia's `gpt-6-luna` answers a request with `temperature: 0` with
 * the generic "The upstream provider rejected the request as invalid.", and the
 * same request without it succeeds (checked live, 2026-12-04, CONFIRMATIONS
 * C-046). Nothing was ever learned, so EVERY compaction call (distil, summarise,
 * measure: all send `temperature: 0`) failed, for the main loop and for
 * sub-agents alike. And even when the message does name the parameter, learning
 * only helped the NEXT call; the failed one was lost.
 *
 * It acts only when the request carried a sampling parameter, the failure is a
 * 400, and the message is not a context-limit one (re-sending a very large
 * request that is over the window would just double the cost). It sends ONE
 * retry. If the retry also fails, nothing is learned and the caller throws the
 * ORIGINAL error. If it succeeds, the parameter is recorded unsupported: the
 * named one when the message names one, else the only one that was sent (with
 * two sent there is no way to tell which one it was, so nothing is recorded and
 * only this call benefits).
 *
 * @returns the retry's result, or `null` when no retry applied or it failed.
 */
async function retryWithoutSamplingParams<T>(
  ctx: LlmRequestContext,
  model: string,
  payload: ResponseCreateParamsBase,
  err: unknown,
  signal: AbortSignal | undefined,
  send: (payload: ResponseCreateParamsBase) => Promise<T>
): Promise<SamplingRetryResult<T> | null> {
  if (!(err instanceof OpenAI.APIError) || err.status !== 400 || signal?.aborted) {
    return null;
  }
  const sent = payload as Record<string, unknown>;
  const present = RESPONSES_SAMPLING_PARAMS.filter((param) => sent[param] !== undefined);
  if (present.length === 0) {
    return null;
  }
  const upstream = pickUpstreamError(err);
  const message = upstream.upstreamMessage ?? err.message ?? '';
  if (classifyContextLimitError(message).kind !== 'none') {
    return null;
  }

  const stripped = withoutSamplingParams(payload);
  if (!stripped) {
    return null;
  }
  let result: T;
  try {
    result = await send(stripped);
  } catch {
    return null;
  }

  const named =
    parseUnsupportedParamFromError(upstream.upstreamMessage ?? '') ??
    parseUnsupportedParamFromError(err.message ?? '');
  const learned =
    named !== null && isKnownSamplingParam(named)
      ? [named]
      : present.length === 1
        ? [...present]
        : [];
  for (const param of learned) {
    recordDiscoveredUnsupportedParam(
      ctx.baseUrl,
      model,
      param,
      ctx.provider ?? 'openai-compatible'
    );
  }
  debugLog.diagnostic({
    layer: 'adapter',
    phase: 'sampling_params_retry',
    requestId: ctx.requestId,
    model,
    baseUrl: ctx.baseUrl,
    removed: present.join(','),
    learned: learned.join(','),
  });
  return { result };
}

/**
 * What a caller may say about the request beyond the canonical params.
 */
export interface ResponseBuildOptions {
  /**
   * Whether a tool result may carry its media (images) in the output.
   *
   * False for an endpoint that has answered HTTP 400 to the multimodal
   * `function_call_output` form — see `services/toolMediaCache.ts`. The
   * tool result then travels as its text alone, which every provider
   * accepts; only the image is lost.
   *
   * Undefined means the default (media included).
   */
  includeToolMedia?: boolean;
}

export function buildResponseParams(
  params: ChatParams,
  stream: boolean,
  diagnostic?: ToolCallDiagnosticContext,
  options?: ResponseBuildOptions
): ResponseCreateParamsBase {
  const effectiveMessages =
    params.visionSupported === false ? stripImagesFromMessages(params.messages) : params.messages;

  const { instructions, input } = toResponseInputItems(
    effectiveMessages,
    options?.includeToolMedia !== false
  );

  const payload: ResponseCreateParamsBase = {
    model: params.model,
    input,
    stream,
  };

  if (instructions) {
    payload.instructions = instructions;
  }

  // Tools.
  const tools = toResponseTools(params.tools);
  if (tools && tools.length > 0) {
    payload.tools = tools;
  }

  // Standard generation parameters — only materialize sampling fields
  // that the active model supports. The per-turn verdicts come from
  // `resolveSamplingParamSupportMap` (see
  // `src/services/samplingParamsCache.ts`) and are populated by the chat
  // route on `params.samplingParamSupport`. When the verdict is
  // unknown (e.g. a non-openai-compat adapter called this path
  // directly), every field flows through — the optimistic default is
  // `'supported'` for both providers.
  applySupportedSamplingParams(
    payload,
    params.options,
    params.samplingParamSupport,
    RESPONSES_SAMPLING_PARAMS
  );

  // Canonical output-token limit.
  if (params.maxOutputTokens !== undefined) {
    payload.max_output_tokens = params.maxOutputTokens;
  }

  // Reasoning effort — maps to the `reasoning.effort` field.
  // `summary: 'auto'` asks the Responses API to return visible reasoning text
  // instead of encrypted reasoning tokens.
  // `default` sends no level, so the model runs with its own setting.
  if (params.reasoningEffort !== undefined && params.reasoningEffort !== 'default') {
    const effort = params.reasoningEffort === 'off' ? 'none' : params.reasoningEffort;
    payload.reasoning = {
      effort,
      ...(effort === 'none' ? {} : { summary: 'auto' as const }),
    };
  } else if (params.think !== undefined) {
    // Fallback for a caller's own `think` flag (web-page compaction).
    // Unlike the previous Chat Completions path, the Responses API supports
    // reasoning alongside function tools, so we do not suppress it when tools
    // are present. `false` explicitly disables reasoning with `effort: 'none'`.
    payload.reasoning = {
      effort: params.think ? 'medium' : 'none',
      ...(params.think ? { summary: 'auto' as const } : {}),
    };
  }

  if (payload.reasoning) {
    // Routed through debugLog rather than console.warn: this fired on
    // EVERY reasoning-bearing request, so a conversation with reasoning
    // enabled printed the payload to the console on every turn. The
    // adapter's own diagnostics all go through debugLog; this one had
    // been left as a console write.
    debugLog.debug('openai_adapter_reasoning', {
      layer: 'adapter',
      provider: 'openai-compatible',
      requestId: diagnostic?.requestId,
      model: params.model,
      effort: payload.reasoning.effort,
      hasSummary: payload.reasoning.summary !== undefined,
    });
  }

  // Response format (JSON mode, structured output).
  if (params.format !== undefined) {
    if (typeof params.format === 'string') {
      // Map legacy string values to the proper object format.
      payload.text =
        params.format === 'json'
          ? { format: { type: 'json_object' } }
          : { format: { type: 'text' } };
    } else {
      // Record<string, unknown> — assume it's a JSON schema config.
      // Cast through unknown first to satisfy TypeScript's structural typing.
      payload.text = {
        format: params.format as unknown as NonNullable<ResponseTextConfig['format']>,
      };
    }
  }

  return payload;
}

async function sendOpenAICompatibleChat(
  ctx: LlmRequestContext,
  params: ChatParams,
  onChunk?: (chunk: ChatApiResponse) => void,
  timeoutMs?: number,
  signal?: AbortSignal
): Promise<ChatApiResponse> {
  const client = buildClient(ctx);

  if (onChunk) {
    // Streaming path with callback.
    const streamParams: StreamChatParams = { ...params, ...(signal ? { signal } : {}) };
    if (timeoutMs !== undefined) streamParams.timeoutMs = timeoutMs;

    const fullMessage: ChatMessage = { role: 'assistant', content: '' };
    let lastChunk: ChatApiResponse | null = null;

    for await (const chunk of sendOpenAICompatibleChatStream(ctx, streamParams)) {
      if (chunk.message?.content) {
        fullMessage.content += chunk.message.content;
      }
      if (chunk.message?.thinking) {
        fullMessage.thinking = `${fullMessage.thinking ?? ''}${chunk.message.thinking}`;
      }
      if (chunk.message?.tool_calls) {
        fullMessage.tool_calls = chunk.message.tool_calls;
      }
      lastChunk = chunk;
      onChunk(chunk);
    }

    if (!lastChunk) throw new Error('No response from OpenAI-compatible endpoint');

    return {
      ...lastChunk,
      message: fullMessage,
    };
  }

  // Non-streaming path.
  const effectiveParams: ChatParams = {
    ...params,
    samplingParamSupport: resolveEffectiveSamplingParamSupport(ctx, params),
  };
  const payload = buildResponseParams(
    effectiveParams,
    false,
    {
      requestId: ctx.requestId,
      provider: ctx.provider ?? 'openai-compatible',
      model: effectiveParams.model,
    },
    { includeToolMedia: toolMediaAllowed(ctx, effectiveParams.model) }
  );
  const requestOptions: Record<string, unknown> = {};
  if (timeoutMs !== undefined) requestOptions.timeout = timeoutMs;
  if (signal) requestOptions.signal = signal;

  try {
    const response = await withRetryAround('chat', signal, ctx.requestId, () =>
      client.responses.create(
        payload as Parameters<typeof client.responses.create>[0],
        requestOptions as Parameters<typeof client.responses.create>[1]
      )
    );
    return toChatApiResponse(response as Response);
  } catch (err) {
    // Teach the cache immediately so the very next call — from ANY
    // caller, not just this one — omits the rejected parameter.
    recordUnsupportedParamIfDiscovered(ctx, params.model, err);
    // A provider that rejects a sampling parameter without naming it is
    // answered with the same request minus the parameter (see the helper).
    const sendOnce = (body: ResponseCreateParamsBase) =>
      withRetryAround('chat', signal, ctx.requestId, () =>
        client.responses.create(
          body as Parameters<typeof client.responses.create>[0],
          requestOptions as Parameters<typeof client.responses.create>[1]
        )
      );
    const retried = await retryWithoutSamplingParams(
      ctx,
      params.model,
      payload,
      err,
      signal,
      sendOnce
    );
    if (retried) {
      return toChatApiResponse(retried.result as Response);
    }
    // A provider that rejects the multimodal tool-result form is answered
    // with the same request minus the media (see the helper).
    const mediaRetried = await retryWithoutToolMedia(
      ctx,
      params.model,
      payload,
      err,
      signal,
      sendOnce
    );
    if (mediaRetried) {
      return toChatApiResponse(mediaRetried.result as Response);
    }
    // Final-failure debug dump only — retry already logged each attempt.
    await logAdapter400(ctx.baseUrl, params.model, payload, err, ctx.requestId);
    throw err;
  }
}

async function* sendOpenAICompatibleChatStream(
  ctx: LlmRequestContext,
  params: StreamChatParams
): AsyncGenerator<ChatApiResponse> {
  const client = buildClient(ctx);
  const effectiveParams: StreamChatParams = {
    ...params,
    samplingParamSupport: resolveEffectiveSamplingParamSupport(ctx, params),
  };
  const payload = buildResponseParams(
    effectiveParams,
    true,
    {
      requestId: ctx.requestId,
      provider: ctx.provider ?? 'openai-compatible',
      model: effectiveParams.model,
    },
    { includeToolMedia: toolMediaAllowed(ctx, effectiveParams.model) }
  );

  let stream: Stream<ResponseStreamEvent>;
  try {
    const requestOptions: Record<string, unknown> = {};
    if (params.signal) requestOptions.signal = params.signal;
    if (params.timeoutMs !== undefined) requestOptions.timeout = params.timeoutMs;

    // Retry only the initial `create()` call. Once it succeeds and we
    // start yielding chunks, any downstream error is the route's
    // problem — re-issuing mid-stream would corrupt client state.
    stream = (await withRetryAround(
      'chat_stream',
      params.signal,
      ctx.requestId,
      () =>
        client.responses.create(
          { ...payload, stream: true } as Parameters<typeof client.responses.create>[0],
          requestOptions as Parameters<typeof client.responses.create>[1]
        ) as unknown as Promise<Stream<ResponseStreamEvent>>
    )) as Stream<ResponseStreamEvent>;
  } catch (err) {
    // Teach the cache immediately so the very next call — from ANY
    // caller, not just this one — omits the rejected parameter.
    recordUnsupportedParamIfDiscovered(ctx, params.model, err);
    const sendOnce = (body: ResponseCreateParamsBase) => {
      const retryOptions: Record<string, unknown> = {};
      if (params.signal) retryOptions.signal = params.signal;
      if (params.timeoutMs !== undefined) retryOptions.timeout = params.timeoutMs;
      return withRetryAround(
        'chat_stream',
        params.signal,
        ctx.requestId,
        () =>
          client.responses.create(
            { ...body, stream: true } as Parameters<typeof client.responses.create>[0],
            retryOptions as Parameters<typeof client.responses.create>[1]
          ) as unknown as Promise<Stream<ResponseStreamEvent>>
      );
    };
    const retried = await retryWithoutSamplingParams(
      ctx,
      params.model,
      payload,
      err,
      params.signal,
      sendOnce
    );
    if (retried) {
      stream = retried.result as Stream<ResponseStreamEvent>;
    } else {
      // A provider that rejects the multimodal tool-result form is answered
      // with the same request minus the media (see the helper). This still
      // happens before the stream opens, so it is safe to re-issue.
      const mediaRetried = await retryWithoutToolMedia(
        ctx,
        params.model,
        payload,
        err,
        params.signal,
        sendOnce
      );
      if (!mediaRetried) {
        // Final-failure debug dump only — retry already logged each attempt.
        await logAdapter400(ctx.baseUrl, params.model, payload, err, ctx.requestId);
        throw err;
      }
      stream = mediaRetried.result as Stream<ResponseStreamEvent>;
    }
  }

  yield* streamResponseEvents(stream, {
    ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
    ...(ctx.provider ? { provider: ctx.provider } : {}),
    model: params.model,
    baseUrl: ctx.baseUrl,
  });
}

// ── Error handling ─────────────────────────────────────────────────────────

async function getOpenAICompatibleApiErrorMessage(error: unknown): Promise<string> {
  if (error instanceof OpenAI.APIError) {
    const status = error.status;
    const outerMessage = error.message || '';
    const upstream = pickUpstreamError(error);
    const header = status
      ? `OpenAI-compatible API error (${status})`
      : 'OpenAI-compatible API error';
    // When the upstream message is meaningful and differs from the outer
    // envelope, surface it — the outer is usually a generic
    // "Provider returned error" wrap from gateways like OpenRouter.
    if (
      upstream.upstreamMessage &&
      upstream.upstreamMessage.length > 0 &&
      upstream.upstreamMessage !== outerMessage
    ) {
      const providerTag = upstream.upstreamProviderName
        ? ` [${upstream.upstreamProviderName}]`
        : '';
      return `${header}: ${outerMessage}${providerTag} — ${upstream.upstreamMessage}`;
    }
    return status ? `${header}: ${outerMessage}` : outerMessage;
  }

  if (error instanceof Error) return error.message;
  return String(error);
}

function serializeOpenAIError(error: unknown): {
  status: number | null;
  message: string;
  type: string | null;
  param: string | null;
  code: string | null;
  requestId: string | null;
  headers: Record<string, string> | null;
  causeMessage: string | null;
} {
  if (!(error instanceof OpenAI.APIError)) {
    return {
      status: null,
      message: error instanceof Error ? error.message : String(error),
      type: null,
      param: null,
      code: null,
      requestId: null,
      headers: null,
      causeMessage:
        error instanceof Error && error.cause instanceof Error ? error.cause.message : null,
    };
  }

  const headers =
    error.headers && typeof error.headers === 'object'
      ? Object.fromEntries(
          Object.entries(error.headers).map(([key, value]) => [
            key,
            Array.isArray(value) ? value.join(', ') : String(value),
          ])
        )
      : null;

  return {
    status: error.status ?? null,
    message: error.message || '',
    type: typeof error.type === 'string' ? error.type : null,
    param: typeof error.param === 'string' ? error.param : null,
    code: typeof error.code === 'string' ? error.code : null,
    requestId: typeof error.requestID === 'string' ? error.requestID : null,
    headers,
    causeMessage: error.cause instanceof Error ? error.cause.message : null,
  };
}

function extractApiErrorDetails(error: unknown): {
  status: number | undefined;
  upstreamError: unknown;
  code: string | null | undefined;
  type: string | undefined;
  param: string | null | undefined;
  requestID: string | null | undefined;
  responseHeaders: Record<string, string>;
} | null {
  if (!(error instanceof OpenAI.APIError)) return null;

  const responseHeaders: Record<string, string> = {};
  try {
    error.headers?.forEach((value: string, key: string) => {
      responseHeaders[key] = value;
    });
  } catch {
    // Some test mocks pass undefined headers. Ignore.
  }

  return {
    status: typeof error.status === 'number' ? error.status : undefined,
    upstreamError: error.error,
    code: error.code ?? null,
    type: error.type,
    param: error.param ?? null,
    requestID: error.requestID ?? null,
    responseHeaders,
  };
}

/**
 * Walk the parsed response body to find the most specific upstream error
 * message. Some providers (notably OpenRouter) wrap the real upstream
 * error in two layers:
 *
 *   1. The OpenAI-compatible envelope: `{error: {message, code, ...}}` —
 *      surface-level, usually a generic "Provider returned error".
 *   2. Inside `metadata.raw`, a stringified JSON of the upstream provider's
 *      actual error (e.g. Azure's `{"error":{"message":"Invalid schema...",
 *      "param":"tools[10].parameters","code":"invalid_function_parameters"}}`).
 *
 * The OpenAI SDK exposes the parsed envelope as `error.error` but throws
 * away the metadata. Without this walker, the application only ever sees
 * the generic outer message, which makes tool-schema / model-capability
 * 400s look identical to network-level failures.
 *
 * The walker is depth-bounded and tolerant of unexpected shapes — it
 * returns `null` if no usable inner message is found, so callers can
 * fall back to the outer envelope.
 */
function extractUpstreamError(error: unknown): {
  message: string | null;
  param: string | null;
  code: string | null;
  providerName: string | null;
  rawBody: string | null;
} {
  const result = {
    message: null as string | null,
    param: null as string | null,
    code: null as string | null,
    providerName: null as string | null,
    rawBody: null as string | null,
  };

  if (!(error instanceof OpenAI.APIError)) return result;

  const body = error.error;
  if (body === undefined || body === null) return result;

  // Stringify once — the OpenRouter `metadata.raw` field is itself a JSON
  // string, so we need both the string and the parsed object for different
  // downstream consumers.
  try {
    result.rawBody = JSON.stringify(body);
  } catch {
    // Circular refs in the parsed body shouldn't happen, but be defensive.
  }

  if (typeof body !== 'object') return result;
  const envelope = body as Record<string, unknown>;

  // OpenRouter envelope: {error: {message, code, metadata: {raw, provider_name, ...}}}
  // Plain OpenAI shape: {error: {message, type, param, code}} — same outer
  // `error` envelope, no metadata. Read both shapes' shared fields here.
  const outerError = envelope.error;
  if (outerError && typeof outerError === 'object') {
    const oe = outerError as Record<string, unknown>;
    if (typeof oe.message === 'string') result.message = oe.message;
    if (typeof oe.code === 'string' || typeof oe.code === 'number') {
      result.code = String(oe.code);
    }
    if (typeof oe.param === 'string') result.param = oe.param;
    if (typeof oe.type === 'string' && !result.code) result.code = oe.type;

    const metadata = oe.metadata;
    if (metadata && typeof metadata === 'object') {
      const m = metadata as Record<string, unknown>;
      if (typeof m.provider_name === 'string') result.providerName = m.provider_name;
      if (typeof m.raw === 'string') {
        // The upstream provider's actual error, JSON-stringified by OpenRouter.
        try {
          const parsed = JSON.parse(m.raw) as Record<string, unknown>;
          // Azure / OpenAI shape: {error: {message, param, code, type}}
          // Some providers put fields at the top level instead.
          const inner = (
            parsed.error && typeof parsed.error === 'object'
              ? (parsed.error as Record<string, unknown>)
              : parsed
          ) as Record<string, unknown>;
          if (typeof inner.message === 'string' && inner.message.length > 0) {
            result.message = inner.message;
          }
          if (typeof inner.param === 'string') result.param = inner.param;
          if (typeof inner.code === 'string') result.code = inner.code;
          if (typeof inner.type === 'string' && !result.code) result.code = inner.type;
        } catch {
          // m.raw wasn't JSON; keep the outer message.
        }
      }
    }
  }

  return result;
}

interface UpstreamErrorFields {
  upstreamMessage: string | null;
  upstreamParam: string | null;
  upstreamCode: string | null;
  upstreamProviderName: string | null;
  upstreamRawBody: string | null;
}

function pickUpstreamError(error: unknown): UpstreamErrorFields {
  const u = extractUpstreamError(error);
  return {
    upstreamMessage: u.message,
    upstreamParam: u.param,
    upstreamCode: u.code,
    upstreamProviderName: u.providerName,
    upstreamRawBody: u.rawBody,
  };
}

async function logAdapter400(
  baseUrl: string,
  model: string | undefined,
  request: unknown,
  error: unknown,
  requestId?: string,
  method: 'POST' = 'POST',
  requestPath: '/v1/responses' = '/v1/responses'
): Promise<void> {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '');
  const requestTarget = `${method} ${normalizedBaseUrl}${requestPath}`;
  const sdkError = serializeOpenAIError(error);
  const apiErrorDetails = extractApiErrorDetails(error);
  const upstream = pickUpstreamError(error);
  const statusLine =
    error instanceof OpenAI.APIError ? error.message : error instanceof Error ? error.message : '';
  const upstreamMessagePreview =
    typeof upstream.upstreamMessage === 'string'
      ? upstream.upstreamMessage.length > 240
        ? `${upstream.upstreamMessage.slice(0, 240)}…`
        : upstream.upstreamMessage
      : null;

  debugLog.debug('adapter_400', {
    layer: 'adapter',
    provider: 'openai-compatible',
    requestId,
    baseUrl: normalizedBaseUrl,
    model,
    requestTarget,
    status: apiErrorDetails?.status,
    providerCode: apiErrorDetails?.code ?? null,
    providerType: apiErrorDetails?.type ?? null,
    providerParam: apiErrorDetails?.param ?? null,
    upstreamRequestId: apiErrorDetails?.requestID ?? null,
    upstreamProviderName: upstream.upstreamProviderName,
    upstreamCode: upstream.upstreamCode,
    upstreamParam: upstream.upstreamParam,
    statusLine,
    upstreamMessage: upstreamMessagePreview,
  });

  console.error(`=== OPENAI ADAPTER 400 ERROR ===`);
  console.error('BASE URL:', normalizedBaseUrl);
  console.error('REQUEST:', requestTarget);
  console.error('SDK ERROR:', JSON.stringify(sdkError));
  console.error('API message:', statusLine || '(none)');
  if (upstream.upstreamMessage && upstream.upstreamMessage !== statusLine) {
    console.error('UPSTREAM message:', upstream.upstreamMessage);
    if (upstream.upstreamParam) console.error('UPSTREAM param:', upstream.upstreamParam);
    if (upstream.upstreamCode) console.error('UPSTREAM code:', upstream.upstreamCode);
    if (upstream.upstreamProviderName)
      console.error('UPSTREAM provider:', upstream.upstreamProviderName);
  }

  await writeDebugDump(
    '400',
    normalizedBaseUrl,
    method,
    requestPath,
    model,
    request,
    error,
    requestId,
    sdkError,
    upstream
  );
}

// ── Debug dump ────────────────────────────────────────────────────────────

async function writeDebugDump(
  tag: string,
  baseUrl: string,
  method: 'POST',
  requestPath: '/v1/responses',
  model: string | undefined,
  request: unknown,
  error: unknown,
  requestId?: string,
  sdkError?: ReturnType<typeof serializeOpenAIError>,
  upstream?: UpstreamErrorFields
): Promise<void> {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '');
  const requestTarget = `${method} ${normalizedBaseUrl}${requestPath}`;
  const stamp = new Date().toISOString().replaceAll(/[.:]/g, '-');
  const fileName = `debug_${tag}_${stamp}.json`;
  // Colocate crash dumps under <cwd>/logs/debug-dumps/ — the same "runtime
  // diagnostics" root the Pino logger uses (see app/lib/debugLogger.ts).
  // Keeps the repo root clean and ensures dumps land under the existing
  // `logs` gitignore rule rather than scattering at the working tree root.
  const dumpDir = path.join(process.cwd(), 'logs', 'debug-dumps');
  const dumpPath = path.join(dumpDir, fileName);
  const serializedError = sdkError ?? serializeOpenAIError(error);
  const upstreamFields = upstream ?? pickUpstreamError(error);

  let apiMessage = '';
  let statusCode: number | undefined;

  if (error instanceof OpenAI.APIError) {
    statusCode = error.status;
    apiMessage = error.message || '';
  } else if (error instanceof Error) {
    apiMessage = error.message;
  }

  try {
    await mkdir(dumpDir, { recursive: true });
    await writeFile(
      dumpPath,
      JSON.stringify(
        {
          requestTarget,
          baseUrl: normalizedBaseUrl,
          model,
          ...(requestId ? { requestId } : {}),
          request,
          error: serializedError,
          // The "upstream" block surfaces the *real* provider error, which
          // some gateways (OpenRouter, Cloudflare AI Gateway, etc.) wrap
          // behind a generic outer envelope. Without this block, every 400
          // looks like "400 Provider returned error" with no clue which
          // field, model, or tool schema the provider actually rejected.
          upstream: {
            message: upstreamFields.upstreamMessage,
            param: upstreamFields.upstreamParam,
            code: upstreamFields.upstreamCode,
            providerName: upstreamFields.upstreamProviderName,
            rawBody: upstreamFields.upstreamRawBody,
          },
          response: {
            status: statusCode,
            message: apiMessage || null,
          },
        },
        null,
        2
      )
    );
    console.error('Debug data saved to:', dumpPath);
  } catch {
    // Ignore file write errors in debug logging.
  }
  console.error(`=== END ${tag} DEBUG ===`);
}

// ── Retry layer ─────────────────────────────────────────────────────────────
//
// The openai-compatible adapter wraps transient-error retries around the
// initial `client.responses.create` call so EVERY consumer of the adapter
// — main chat, sub-agents, compaction distill/measure/summarize, title
// generation, prompt-loop judge/critic — benefits, not just the chat
// route. The chat route's own retry loop stays as a fallback for cases
// this layer can't handle (mid-stream failures after chunks have yielded
// to the client).
//
// Retry happens ONLY on the initial request (before any chunk is yielded),
// because once content has streamed to the client the route's `clear_assistant`
// can only remove the last committed assistant message — not the in-flight
// partial — so a transparent mid-stream retry would corrupt client state.

/** Hard-coded fallback when no `retry` block is present in config. */
const DEFAULT_RETRY: Required<AdapterRetryConfig> = DEFAULT_ADAPTER_RETRY;

/** TTL cache for the persisted retry config — avoids a disk read on every chat call. */
const RETRY_CACHE_TTL_MS = 60_000;
let cachedRetryConfig: { value: Required<AdapterRetryConfig>; expiresAt: number } | null = null;

async function loadRetryConfig(): Promise<Required<AdapterRetryConfig>> {
  const now = Date.now();
  if (cachedRetryConfig && cachedRetryConfig.expiresAt > now) {
    return cachedRetryConfig.value;
  }
  try {
    const cfg = await loadConfig();
    const r = cfg?.retry ?? {};
    const merged: Required<AdapterRetryConfig> = {
      enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULT_RETRY.enabled,
      maxAttempts:
        typeof r.maxAttempts === 'number' &&
        r.maxAttempts >= 1 &&
        r.maxAttempts <= RETRY_MAX_ATTEMPTS_LIMIT
          ? r.maxAttempts
          : DEFAULT_RETRY.maxAttempts,
      baseDelayMs:
        typeof r.baseDelayMs === 'number' && r.baseDelayMs >= 0
          ? r.baseDelayMs
          : DEFAULT_RETRY.baseDelayMs,
      maxDelayMs:
        typeof r.maxDelayMs === 'number' && r.maxDelayMs >= 0
          ? r.maxDelayMs
          : DEFAULT_RETRY.maxDelayMs,
      retryableStatuses: Array.isArray(r.retryableStatuses)
        ? r.retryableStatuses.filter(
            (s): s is number => typeof s === 'number' && s >= 100 && s < 600
          )
        : DEFAULT_RETRY.retryableStatuses,
    };
    cachedRetryConfig = { value: merged, expiresAt: now + RETRY_CACHE_TTL_MS };
    return merged;
  } catch {
    // Fall back to defaults if the config can't be loaded (e.g. mid-test).
    return DEFAULT_RETRY;
  }
}

/**
 * Test/admin helper: drop the cached retry config so the next call
 * re-reads from disk. Mirrors `clearCapCache` / `clearVisionCache`.
 */
export function clearRetryConfigCache(): void {
  cachedRetryConfig = null;
}

/**
 * Pure classifier: is this error transient?
 *
 * Two kinds of transient failure are recognised:
 *
 * 1. A status in the configured retryable list (429, 5xx, ...).
 * 2. A connection-level failure — a dropped socket, a refused connection,
 *    a fetch failure. These carry no status at all, so they need their
 *    own branch; see `isConnectionFailure`.
 */
function isAdapterRetryableError(err: unknown, retryableStatuses: readonly number[]): boolean {
  if (!err || typeof err !== 'object') return false;
  const status = (err as { status?: unknown }).status;
  if (typeof status === 'number' && retryableStatuses.includes(status)) return true;
  return isConnectionFailure(err);
}

/**
 * True when the error — or the error it wraps — is a connection-level
 * failure rather than an HTTP-level one.
 *
 * The OpenAI SDK's `APIConnectionError` is invisible to a status check: it
 * is constructed as `super(undefined, undefined, message, undefined)`, so
 * its `status` is `undefined`, and it puts the underlying network error on
 * `err.cause` — that is where `ECONNRESET` / `UND_ERR_SOCKET` live. Its own
 * `message` is the SDK's generic 'Connection error.', which matches neither
 * 'fetch failed' nor 'network timeout', the two substrings the shared
 * `hasRetryableMessage` looks for. So the type, the cause's code and the
 * cause's message all have to be consulted; the wrapper alone says nothing.
 *
 * The SDK's own retry layer used to cover this case, but it is now pinned
 * off (`maxRetries: 0` on the client) so that the adapter's configurable
 * layer is the only one — which makes this branch load-bearing.
 */
function isConnectionFailure(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;

  // The SDK's connection errors. `APIConnectionTimeoutError` extends
  // `APIConnectionError`, so this covers both.
  if (err instanceof OpenAI.APIConnectionError) return true;

  const candidates: unknown[] = [err, (err as { cause?: unknown }).cause];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;

    const code = (candidate as { code?: unknown }).code;
    if (typeof code === 'string' && isRetryableNetworkCode(code)) return true;

    const message = (candidate as { message?: unknown }).message;
    if (typeof message === 'string' && hasRetryableMessage(message)) return true;
  }
  return false;
}

/**
 * Read a server-supplied `Retry-After` hint in milliseconds, capped at
 * `maxDelayMs`. Returns null if absent or unparseable. The parsing lives in
 * `getRetryAfterDelayMs` (`src/services/retryable.ts`), shared with the web
 * compactor's retry.
 */
function getRetryAfterMs(err: unknown, maxDelayMs: number): number | null {
  return getRetryAfterDelayMs(err, maxDelayMs);
}

/**
 * Sleep for `ms` milliseconds, resolving early if `signal` aborts.
 * Mirrors the abort-aware pattern used by the chat route's own retry loop
 * (see `src/app/api/chat/route.ts:1229-1236`).
 */
function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run `fn` with retry-on-transient-error semantics. Only wraps the initial
 * request; once `fn` resolves successfully, the caller streams the result
 * (and any subsequent stream errors are NOT retried here — see the file
 * header for why).
 *
 * @param label      Short identifier for the debug-log trace (e.g. 'chat_stream').
 * @param signal     Inbound AbortSignal. Aborts short-circuit the sleep.
 * @param requestId  Optional request UUID for log correlation.
 * @param fn         The actual `client.responses.create` invocation.
 */
async function withRetryAround<T>(
  label: string,
  signal: AbortSignal | undefined,
  requestId: string | undefined,
  fn: () => Promise<T>
): Promise<T> {
  const cfg = await loadRetryConfig();
  if (!cfg.enabled) {
    return fn();
  }

  const maxAttempts = cfg.maxAttempts;
  const baseDelayMs = cfg.baseDelayMs;
  const maxDelayMs = cfg.maxDelayMs;
  const retryableStatuses = cfg.retryableStatuses;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (!isAdapterRetryableError(err, retryableStatuses) || attempt >= maxAttempts) {
        throw err;
      }
      const retryAfterMs = getRetryAfterMs(err, maxDelayMs);
      const expDelay = Math.min(baseDelayMs * Math.pow(2, attempt - 1), maxDelayMs);
      const delayMs = retryAfterMs ?? expDelay;
      const status =
        err && typeof err === 'object' && 'status' in err
          ? (err as { status: unknown }).status
          : null;

      debugLog.debug('openai_adapter_retry', {
        layer: 'adapter',
        provider: 'openai-compatible',
        requestId,
        label,
        attempt,
        maxAttempts,
        status,
        delayMs,
        retryAfterMs,
        message: err instanceof Error ? err.message : String(err),
      });

      await abortableSleep(delayMs, signal);
    }
  }
  // Unreachable: the loop either returns on success or throws on the last attempt.
  throw lastError;
}

// ── Adapter export ──────────────────────────────────────────────────────────

export const openaiCompatibleAdapter: LlmAdapter = {
  id: 'openai-compatible',
  buildRequestClient: buildAxiosClient,
  fetchModels: fetchOpenAICompatibleModels,
  fetchModelInfo: fetchOpenAICompatibleModelInfo,
  fetchSamplingParamSupport: fetchOpenAICompatibleSamplingParamSupport,
  getModelContextLimit: getOpenAICompatibleContextLimit,
  sendChat: sendOpenAICompatibleChat,
  sendChatStream: sendOpenAICompatibleChatStream,
  getApiErrorMessage: getOpenAICompatibleApiErrorMessage,
  getTurnStats: (response: ChatApiResponse) => {
    if (!Number.isFinite(response.prompt_eval_count) || !Number.isFinite(response.eval_count)) {
      return null;
    }
    return {
      promptEvalCount: response.prompt_eval_count ?? 0,
      evalCount: response.eval_count ?? 0,
    };
  },
};
