import axios, { type AxiosInstance, type AxiosRequestConfig } from 'axios';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

import type { ReasoningEffort } from '@/types/chatConfig';

import { debugLog } from '@/app/lib/debugLogger';
import { MODEL_LIST_TIMEOUT_MS } from '@/constants';
import { getModelContextLimitFromInfo } from '@/services/llmContextLimit';
import {
  isNonThinking,
  isNonThinkingMessage,
  recordNonThinking,
} from '@/services/nonThinkingCache';

import type {
  AxiosLike,
  ChatApiResponse,
  ChatMessage,
  ChatParams,
  LlmAdapter,
  LlmModel,
  LlmModelInfo,
  LlmRequestContext,
  LlmTurnStats,
  StreamChatParams,
} from './llmAdapter';

interface TagsResponse {
  models: LlmModel[];
}

/**
 * Ollama's `/api/ps` response. Each loaded model reports the runtime
 * context length that Ollama has actually allocated to the runner.
 * The latter may differ from the modelfile's declared `num_ctx` if
 * the user started the runner with a custom value (e.g.
 * `ollama run --num-ctx 8192 llama3`).
 */
interface PsResponse {
  models: Array<{
    name: string;
    context_length?: number;
  }>;
}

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
 * The value of Ollama's top-level `think` field, the only place it reads a
 * level from (`options` has no such key and drops it).
 *
 * A level is sent as picked; `off` and `none` are `false`. With no level, a
 * caller's own `think` flag applies. A level the model does not take is Ollama's to
 * reject: Ollama Cloud answers 400 `invalid think value` (seen 2026-12-13 with
 * `minimal` and `xhigh` on `gpt-oss:20b`).
 */
export function ollamaThinkValue(
  reasoningEffort: ReasoningEffort | undefined,
  think: boolean | undefined
): ReasoningEffort | boolean | undefined {
  // `default` is "send no level": the caller's own `think` flag, if any, applies.
  if (reasoningEffort === undefined || reasoningEffort === 'default') return think;
  return reasoningEffort === 'off' || reasoningEffort === 'none' ? false : reasoningEffort;
}

function buildChatPayload(params: ChatParams, stream: boolean) {
  const messages =
    params.visionSupported === false ? stripImagesFromMessages(params.messages) : params.messages;

  const options: Record<string, unknown> = {
    // A window of 0 means "none is set" (Phase 3.3): send nothing rather than
    // a zero the runner would act on.
    ...(params.numCtx !== undefined && params.numCtx > 0 ? { num_ctx: params.numCtx } : {}),
    ...params.options,
  };

  // Map the canonical output-token limit to Ollama's native option.
  if (params.maxOutputTokens !== undefined) {
    options.num_predict = params.maxOutputTokens;
  }

  const payload: Record<string, unknown> = {
    model: params.model,
    messages,
    tools: params.tools,
    stream,
    options,
  };
  const think = ollamaThinkValue(params.reasoningEffort, params.think);
  if (think !== undefined) {
    payload.think = think;
  }

  if (params.format !== undefined) {
    payload.format = params.format;
  }

  return payload;
}

function getOllamaTurnStats(response: ChatApiResponse): LlmTurnStats | null {
  if (!Number.isFinite(response.prompt_eval_count) || !Number.isFinite(response.eval_count)) {
    return null;
  }

  const stats: LlmTurnStats = {
    promptEvalCount: response.prompt_eval_count ?? 0,
    evalCount: response.eval_count ?? 0,
  };

  const totalDuration = response.total_duration;
  if (typeof totalDuration === 'number') {
    stats.totalDuration = totalDuration;
  }
  const promptEvalDuration = response.prompt_eval_duration;
  if (typeof promptEvalDuration === 'number') {
    stats.promptEvalDuration = promptEvalDuration;
  }
  const evalDuration = response.eval_duration;
  if (typeof evalDuration === 'number') {
    stats.evalDuration = evalDuration;
  }
  const loadDuration = response.load_duration;
  if (typeof loadDuration === 'number') {
    stats.loadDuration = loadDuration;
  }

  return stats;
}

/**
 * Build an axios client for Ollama requests. When an API key is
 * present in the context, create a per-request instance with the
 * Authorization header so concurrent requests with different keys
 * cannot leak each other's credentials. When no key is configured,
 * return the shared axios default — this keeps local Ollama
 * instances (which need no auth) working unchanged.
 */
function buildOllamaClient(ctx: LlmRequestContext): AxiosInstance {
  if (ctx.apiKey && ctx.apiKey.length > 0) {
    return axios.create({
      headers: { Authorization: `Bearer ${ctx.apiKey}` },
    });
  }
  return axios;
}

/**
 * Fetch the runtime context length for a model that is currently loaded
 * in the Ollama runner. Returns null if the model is not loaded, the
 * endpoint is unreachable, or the response is missing the field.
 *
 * This value is authoritative when the model is loaded: it reflects what
 * Ollama will actually enforce on the next request, not what the
 * modelfile claims. The model-info path (`/api/show`) returns the
 * modelfile's declared `num_ctx`, which can be overridden at runner
 * start; this function returns the *effective* value.
 */
async function fetchOllamaRunningModelContextLength(
  ctx: LlmRequestContext,
  modelName: string
): Promise<number | null> {
  const client = buildOllamaClient(ctx);
  try {
    const response = await client.get<PsResponse>(`${ctx.baseUrl}/api/ps`);
    const models = response.data.models || [];
    const model = models.find((m) => m.name === modelName || m.name.startsWith(`${modelName}:`));
    const contextLength = model?.context_length;
    if (typeof contextLength === 'number' && Number.isInteger(contextLength) && contextLength > 0) {
      return contextLength;
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchOllamaModels(ctx: LlmRequestContext): Promise<LlmModel[]> {
  const client = buildOllamaClient(ctx);
  const response = await client.get<TagsResponse>(`${ctx.baseUrl}/api/tags`, {
    timeout: MODEL_LIST_TIMEOUT_MS,
  });
  return response.data.models || [];
}

async function fetchOllamaModelInfo(
  ctx: LlmRequestContext,
  modelName: string,
  _preFetchedModels?: LlmModel[]
): Promise<LlmModelInfo> {
  // Ollama exposes a per-model /api/show endpoint, so we ignore the
  // pre-fetched list and always hit the upstream directly. The optional
  // argument exists only to satisfy the shared LlmAdapter interface.
  const client = buildOllamaClient(ctx);
  const response = await client.post<LlmModelInfo>(
    `${ctx.baseUrl}/api/show`,
    { name: modelName },
    { timeout: MODEL_LIST_TIMEOUT_MS }
  );
  return response.data;
}

/**
 * POST `/api/chat`. A model that cannot think rejects `think: true` and any
 * level, so it is asked again without the field and remembered. Any other
 * failure is logged and rethrown unchanged.
 */
async function postOllamaChat<T>(
  client: AxiosInstance,
  ctx: LlmRequestContext,
  params: ChatParams,
  stream: boolean,
  config: AxiosRequestConfig
): Promise<{ data: T }> {
  const payload = buildChatPayload(params, stream);
  if (payload.think && isNonThinking(ctx.baseUrl, params.model)) delete payload.think;
  const post = () =>
    client.post<T>(`${ctx.baseUrl}/api/chat`, payload, config).catch(async (err: unknown) => {
      // Also turns a streamed error body into a string, which is read below.
      await logOllamaBadRequest(err, ctx, params.model);
      throw err;
    });
  try {
    return await post();
  } catch (err) {
    if (!payload.think || !axios.isAxiosError(err) || err.response?.status !== 400) throw err;
    if (!isNonThinkingMessage(JSON.stringify(err.response.data ?? ''))) throw err;
    delete payload.think;
    const response = await post();
    recordNonThinking(ctx.baseUrl, params.model);
    debugLog.diagnostic({
      layer: 'adapter',
      phase: 'non_thinking_retry',
      requestId: ctx.requestId,
      provider: 'ollama',
      model: params.model,
      baseUrl: ctx.baseUrl,
    });
    return response;
  }
}

async function sendOllamaChat(
  ctx: LlmRequestContext,
  params: ChatParams,
  onChunk?: (chunk: ChatApiResponse) => void,
  timeoutMs?: number | undefined,
  signal?: AbortSignal
): Promise<ChatApiResponse> {
  const client = buildOllamaClient(ctx);
  const config: AxiosRequestConfig = {};
  if (timeoutMs !== undefined) config.timeout = timeoutMs;
  if (signal) config.signal = signal;

  if (onChunk) {
    const streamParams: StreamChatParams = { ...params, ...(signal ? { signal } : {}) };
    if (timeoutMs !== undefined) streamParams.timeoutMs = timeoutMs;
    const fullMessage: ChatMessage = { role: 'assistant', content: '' };
    let lastChunk: ChatApiResponse | null = null;

    for await (const chunk of sendOllamaChatStream(ctx, streamParams)) {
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

    if (!lastChunk) throw new Error('No response from Ollama');
    return {
      ...lastChunk,
      message: fullMessage,
    };
  }

  const response = await postOllamaChat<ChatApiResponse>(client, ctx, params, false, config);

  return response.data;
}

async function* sendOllamaChatStream(
  ctx: LlmRequestContext,
  params: StreamChatParams
): AsyncGenerator<ChatApiResponse> {
  const client = buildOllamaClient(ctx);
  const requestConfig: AxiosRequestConfig = {
    responseType: 'stream',
  };
  if (params.signal) {
    requestConfig.signal = params.signal;
  }
  if (params.timeoutMs !== undefined) {
    requestConfig.timeout = params.timeoutMs;
  }

  const response = await postOllamaChat<NodeJS.ReadableStream>(
    client,
    ctx,
    params,
    true,
    requestConfig
  );

  const lineReader = createInterface({
    input: response.data as NodeJS.ReadableStream,
    crlfDelay: Infinity,
  });

  const streamStartedAt = Date.now();
  let lineCount = 0;
  let lastLineAt = streamStartedAt;
  let sawFirstLine = false;
  debugLog.diagnostic({
    layer: 'adapter',
    phase: 'model_request_start',
    requestId: ctx.requestId,
    provider: ctx.provider,
    model: params.model,
    baseUrl: ctx.baseUrl,
    result: 'stream_opened',
  });

  try {
    for await (const line of lineReader) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const parsed = JSON.parse(trimmed) as ChatApiResponse;
        const now = Date.now();
        lineCount += 1;
        lastLineAt = now;
        if (!sawFirstLine) {
          sawFirstLine = true;
          debugLog.diagnostic({
            layer: 'adapter',
            phase: 'model_first_chunk',
            requestId: ctx.requestId,
            provider: ctx.provider,
            model: params.model,
            baseUrl: ctx.baseUrl,
            elapsedMs: now - streamStartedAt,
          });
        }
        yield parsed;
      } catch {
        continue;
      }
    }
  } finally {
    debugLog.diagnostic({
      layer: 'adapter',
      phase: 'model_complete',
      requestId: ctx.requestId,
      provider: ctx.provider,
      model: params.model,
      baseUrl: ctx.baseUrl,
      elapsedMs: Date.now() - streamStartedAt,
      sinceLastChunkMs: Date.now() - lastLineAt,
      chunkCount: lineCount,
      result: sawFirstLine ? 'streamed' : 'no_lines',
    });
    lineReader.close();
  }
}

/** How much of a 400 body the diagnostic log keeps. */
const OLLAMA_ERROR_BODY_PREVIEW_CHARS = 1000;

/**
 * Log the body of a 400 from Ollama, so that a rejection can be explained
 * afterwards. The OpenAI-compatible path dumps its 400 bodies; the Ollama path
 * logged only the status, which left the sub-agent's "context window exceeds
 * limit" 400 unexplained.
 *
 * The stream body is read once and stored back on the error as a string, so
 * `getOllamaApiErrorMessage` still gets the text when the caller shows it, and
 * the error is then rethrown unchanged.
 */
export async function logOllamaBadRequest(
  error: unknown,
  ctx: LlmRequestContext,
  model: string
): Promise<void> {
  if (!axios.isAxiosError(error) || error.response?.status !== 400) return;

  const data: unknown = error.response.data;
  if (data instanceof Readable) {
    const chunks: Buffer[] = [];
    for await (const chunk of data) {
      chunks.push(Buffer.from(chunk));
    }
    error.response.data = Buffer.concat(chunks).toString('utf8');
  }

  const body = typeof error.response.data === 'string' ? error.response.data.trim() : '';
  debugLog.diagnostic({
    layer: 'adapter',
    phase: 'error',
    requestId: ctx.requestId,
    provider: 'ollama',
    model,
    baseUrl: ctx.baseUrl,
    errorStatus: 400,
    errorBody:
      body.length > OLLAMA_ERROR_BODY_PREVIEW_CHARS
        ? `${body.slice(0, OLLAMA_ERROR_BODY_PREVIEW_CHARS)}…`
        : body,
  });
}

async function getOllamaApiErrorMessage(error: unknown): Promise<string> {
  if (axios.isAxiosError(error)) {
    if (error.response?.data) {
      const data = error.response.data;

      if (data instanceof Readable) {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of data) {
            chunks.push(chunk);
          }
          const body = Buffer.concat(chunks).toString();
          try {
            const json = JSON.parse(body);
            if (json.error) return `${error.message}: ${json.error}`;
          } catch {
            if (body.trim()) return `${error.message}: ${body.trim()}`;
          }
        } catch {
          // Fallback to error.message if reading stream fails
        }
      } else if (typeof data === 'object' && data && 'error' in data) {
        return `${error.message}: ${String((data as { error: unknown }).error)}`;
      } else if (typeof data === 'string' && data.trim()) {
        return `${error.message}: ${data.trim()}`;
      }
    }
    return error.message;
  }

  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

export const ollamaAdapter: LlmAdapter = {
  id: 'ollama',
  // When no API key is configured, the shared `axios` default is returned
  // (no per-request overhead). When an API key is present, a fresh
  // axios instance with the Authorization header is created so concurrent
  // requests with different keys cannot leak each other's credentials.
  buildRequestClient: (ctx: LlmRequestContext): AxiosLike => buildOllamaClient(ctx),
  fetchModels: fetchOllamaModels,
  fetchModelInfo: fetchOllamaModelInfo,
  getModelContextLimit: getModelContextLimitFromInfo,
  sendChat: sendOllamaChat,
  sendChatStream: sendOllamaChatStream,
  getApiErrorMessage: getOllamaApiErrorMessage,
  getTurnStats: getOllamaTurnStats,
  fetchRunningModelContextLength: fetchOllamaRunningModelContextLength,
};
