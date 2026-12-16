// GET /api/context-breakdown?sessionId=<id>&model=<name>&providerId=<id>
//
// The on-demand sibling of the breakdown the chat route attaches to `done`.
//
// WHY it exists: the `done` snapshot describes the request of the last
// completed turn. That is wrong or missing exactly when the popover is looked
// at — right after `/compact` the snapshot is cleared, after changing the
// context window (`/ctx`, Settings) its limit and free space are stale, and a
// fresh conversation has no snapshot at all. This route measures the CURRENT
// state: the session's stored messages, the system prompt (and skills) the
// active config would send, the merged native + MCP tool list, and the window
// the server resolves for the selected model.
//
// It makes NO LLM call. It may probe the provider for the model's maximum
// (cached, see `capResolver.ts`, same as `/api/numctx`) and connect the enabled
// MCP servers to build the tool list (same as a turn). The vision verdict for
// the system prompt comes from the cache / provider default only — it does NOT
// ask the provider for model metadata, because a dead provider must not stall
// a popover (the chat route fills the cache on every turn). Only a configured
// provider is ever contacted: the route takes an id and a model name, never a
// URL, and the response holds numbers and a short error string, never a key.
//
// The snapshot is ESTIMATED (`estimated: true`): there is no provider prompt
// count for a request that has not been sent, so the slices are measured with
// the calibrated tokenizer and `usedTokens` is their sum (`other` is 0).
//
// All three query parameters are optional:
//   - `sessionId`: the conversation whose stored messages to measure; absent
//     means an empty conversation (a brand-new chat before its first turn).
//     A supplied id that names no session is a 404, not an empty history.
//   - `model` / `providerId`: default to the saved selection
//     (`config.model` / `config.activeProviderId`). The page passes the
//     conversation's own selection, which may differ from the saved defaults.
//
// Responds `{ breakdown, model, providerId }` (`ContextBreakdownResponse`).
import { type NextRequest, NextResponse } from 'next/server';

import type { ToolDefinition } from '@/services/adapters/llmAdapter';
import type { Config, ProviderConfig } from '@/types/chatConfig';
import type { ContextBreakdownResponse } from '@/types/contextBreakdown';

import { MCP_TOOL_SEARCH_THRESHOLD } from '@/constants';
import { getMCPToolsForRequest } from '@/mcp';
import { createSystemPrompt } from '@/services/chatSession';
import { readConfig } from '@/services/configManager';
import { computeTurnContextBreakdown } from '@/services/contextBreakdown';
import { resolveNumCtx } from '@/services/contextWindow/resolveNumCtx';
import { loadSessionMessagesForCounting, sessionExists } from '@/services/history';
import { getLlmModelVisionSupportAsync } from '@/services/llm';
import { resolveProviderRequestContext } from '@/services/providerResolver';
import { withRunCommandRedactionState } from '@/tools/impl/runCommandTool';
import { TOOLS } from '@/tools/tools';

export const dynamic = 'force-dynamic';

function textParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name)?.trim();
  return value || undefined;
}

/**
 * A strict positive integer from a query string. An ABSENT or blank parameter
 * is `null` (no session); a present value that is not a positive integer is
 * reported as invalid, so `?sessionId=abc` is a 400 rather than silently an
 * empty conversation.
 */
function sessionIdParam(url: URL): { sessionId: number | null; invalid: boolean } {
  const raw = url.searchParams.get('sessionId');
  if (raw === null || raw.trim() === '') return { sessionId: null, invalid: false };
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { sessionId: null, invalid: true };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return { sessionId: null, invalid: true };
  return { sessionId: parsed, invalid: false };
}

/**
 * Vision support for the model from the vision cache / provider default — the
 * same verdict a turn resolves — with NO metadata probe. The chat route fills
 * the cache on every turn; a popover open must not wait on a provider that may
 * be down (an unbounded `/v1/models` fetch is exactly the hang this avoids).
 * The verdict only shapes the `fetch_image` prose in the system prompt.
 */
async function resolveVisionForPrompt(
  provider: ProviderConfig,
  model: string
): Promise<boolean | undefined> {
  try {
    const resolved = await getLlmModelVisionSupportAsync(
      provider.baseUrl,
      model,
      provider.provider
    );
    return resolved.visionSupported;
  } catch {
    return undefined;
  }
}

/**
 * The merged tool list a turn would send (static native tools + the MCP
 * definitions), built the way the chat route builds it so the two snapshots
 * count the same list. MCP discovery is best-effort: a failure falls back to
 * the native tools only, exactly as a turn does.
 */
async function buildToolsForBreakdown(
  config: Config
): Promise<((typeof TOOLS)[number] | ToolDefinition)[]> {
  let mergedTools: ((typeof TOOLS)[number] | ToolDefinition)[];
  try {
    const { definitions } = await getMCPToolsForRequest({
      searchThreshold: MCP_TOOL_SEARCH_THRESHOLD,
      forceSearch: config.mcpToolSearch === true,
    });
    mergedTools = [...TOOLS, ...definitions];
  } catch {
    mergedTools = [...TOOLS];
  }
  // The model is told whether secret redaction is on; that sentence is part
  // of the run_command definition, so the measured list carries it too.
  const redacted = withRunCommandRedactionState(mergedTools, config.redactSecrets ?? true);
  // Tools the user disabled for the main agent are not sent in a turn
  // (`config.tools.disabledMain` filters them out of the request), so they
  // must not be counted here either.
  const disabledMain = config.tools?.disabledMain ?? [];
  return disabledMain.length > 0
    ? redacted.filter((tool) => !disabledMain.includes(tool.function.name))
    : redacted;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const url = new URL(request.url);
    const saved = await readConfig();
    if (!saved.ok) {
      return NextResponse.json({ error: saved.message }, { status: 503 });
    }
    const config = saved.config;

    const model = textParam(url, 'model') ?? config.model;
    if (!model) {
      return NextResponse.json({ error: 'No model is selected.' }, { status: 400 });
    }
    const providerId = textParam(url, 'providerId') ?? config.activeProviderId;
    const resolved = resolveProviderRequestContext(config, providerId, model);
    if (!resolved) {
      // Same refusal and wording as `/api/numctx`: an explicit id that names
      // no configured provider is named, because the id is what the owner
      // has to fix.
      return NextResponse.json(
        {
          error: providerId
            ? `The provider "${providerId}" is not configured.`
            : 'No configured provider matches this request.',
        },
        { status: 400 }
      );
    }

    const { sessionId, invalid: invalidSessionId } = sessionIdParam(url);
    if (invalidSessionId) {
      return NextResponse.json(
        { error: 'Invalid session ID. Must be a positive integer.' },
        { status: 400 }
      );
    }
    if (sessionId !== null && !sessionExists(sessionId)) {
      return NextResponse.json(
        { error: `Session with id ${sessionId} not found.` },
        { status: 404 }
      );
    }
    const conversationMessages =
      sessionId === null
        ? []
        : loadSessionMessagesForCounting(sessionId).filter((message) => message.role !== 'system');

    const [windowResolution, visionSupported, tools] = await Promise.all([
      resolveNumCtx({
        ctx: resolved.ctx,
        model,
        providerNumCtx: resolved.provider.numCtx,
        configNumCtx: config.numCtx,
      }),
      resolveVisionForPrompt(resolved.provider, model),
      buildToolsForBreakdown(config),
    ]);

    const effectiveYolo = typeof config.yolo === 'boolean' ? config.yolo : false;
    const effectiveCiteSources =
      typeof config.citeSources === 'boolean' ? config.citeSources : true;
    const systemPrompt = createSystemPrompt(visionSupported, effectiveYolo, effectiveCiteSources);

    const breakdown = computeTurnContextBreakdown({
      model,
      systemPrompt,
      conversationMessages,
      tools,
      // 0 when no context size is set: an unknown window yields no buffer,
      // trigger or free space, which is what the popover should show.
      limitTokens: windowResolution.effective ?? 0,
      // No provider count exists for a request that was not sent: the
      // slices' own sum is the used count and the snapshot is estimated.
      usedTokens: 0,
    });

    const body: ContextBreakdownResponse = {
      breakdown,
      model,
      providerId: resolved.provider.id,
    };
    return NextResponse.json(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json(
      { error: `Failed to measure the context breakdown: ${message}` },
      { status: 500 }
    );
  }
}
