import { describeError } from '@/util/error';

import type { SlashCommandContext, SlashCommandHandler } from './types';

import { postJson, readErrorMessage } from './shared';

/** One server as `GET /api/mcp` describes it. */
interface McpServerSummary {
  name: string;
  status: string;
  transport: string;
  description?: string;
  lastError?: string;
  toolCount: number;
  tools: Array<{ name: string; description?: string; fullName: string }>;
  authUrl?: string;
}

const MCP_STATUS_EMOJI: ReadonlyMap<string, string> = new Map([
  ['connected', '🟢'],
  ['connecting', '🟡'],
  ['error', '🔴'],
  ['auth_required', '🔐'],
  ['not_loaded', '⚪'],
]);
const UNKNOWN_STATUS_EMOJI = '⚪';

/** Mirrors the API route's `VALID_NAME_REGEX`. */
const VALID_SERVER_NAME = /^[\w-]+$/i;

const MCP_USAGE =
  'Usage: /mcp [list|reload|auth <server>]\n\n/mcp list   - show configured servers and their tools\n/mcp reload - close all clients and re-read mcp.json\n/mcp auth <server> - re-authenticate an OAuth-protected server';

const MCP_AUTH_USAGE =
  'Usage: /mcp auth <server>\n\nRe-authenticates the named MCP server with OAuth 2.1 + PKCE. The auth URL is printed to the locopilot dev-server stderr; if you are running the chat UI, the "needs auth" pill in the MCP tab is also a click-to-authenticate shortcut.';

/** The `/mcp list` lines for one server: its status, last error and tools. */
export function formatMcpServer(server: McpServerSummary): string[] {
  const statusEmoji = MCP_STATUS_EMOJI.get(server.status) ?? UNKNOWN_STATUS_EMOJI;
  const desc = server.description ? ` — ${server.description}` : '';
  const toolWord = server.toolCount === 1 ? 'tool' : 'tools';
  const lines = [
    `  ${statusEmoji} ${server.name} [${server.transport}] (${server.status}, ${server.toolCount} ${toolWord})${desc}`,
  ];
  if (server.lastError) {
    lines.push(`      last error: ${server.lastError}`);
  }
  if (server.status === 'auth_required') {
    lines.push(`      run /mcp auth ${server.name} to re-authenticate`);
  }
  for (const tool of server.tools) {
    const toolDesc = tool.description ? ` — ${tool.description}` : '';
    lines.push(`      • ${tool.fullName}${toolDesc}`);
  }
  return lines;
}

async function reloadMcp({ addSystem }: SlashCommandContext): Promise<void> {
  try {
    const response = await postJson('/api/mcp', { action: 'reload' });
    if (!response.ok) {
      throw new Error(await readErrorMessage(response));
    }
    addSystem('🔄 MCP servers reloaded.');
  } catch (err) {
    addSystem(`MCP reload failed: ${describeError(err)}`);
  }
}

async function authenticateMcp(target: string, { addSystem }: SlashCommandContext): Promise<void> {
  if (!target) {
    addSystem(MCP_AUTH_USAGE);
    return;
  }
  // Bug #11 fix: client-side server-name validation mirrors the API
  // route's `VALID_NAME_REGEX` so a typo gives an immediate, in-context
  // error rather than a 400 round-trip. The API also validates, so this is
  // belt-and-suspenders.
  if (!VALID_SERVER_NAME.test(target)) {
    addSystem(`MCP auth failed: server name "${target}" is invalid (must match /^[a-z0-9_-]+$/i).`);
    return;
  }
  try {
    const response = await postJson('/api/mcp/auth', { server: target });
    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      connected?: boolean;
      authUrl?: string;
    };
    if (!response.ok || data.ok !== true) {
      throw new Error(data.error ?? `HTTP ${response.status}`);
    }
    if (data.connected === true) {
      addSystem(`✅ MCP server "${target}" authenticated and connected.`);
      return;
    }
    // F9: the auth flow now runs in the background and the route returns
    // the authorization URL, so show it inline instead of sending the user
    // hunting through the dev-server stderr.
    const authUrlLine = data.authUrl ? `Open this URL to approve access:\n${data.authUrl}\n` : '';
    addSystem(
      `🔐 MCP server "${target}" requires authorization.\n${authUrlLine}The connection will retry automatically once you approve.`
    );
  } catch (err) {
    addSystem(`MCP auth failed: ${describeError(err)}`);
  }
}

async function listMcp({ addSystem }: SlashCommandContext): Promise<void> {
  try {
    // F7: eager connect is now opt-in server-side, so the discovery path
    // must ask for it explicitly — otherwise a fresh process would render
    // every server with an empty tool list.
    const response = await fetch('/api/mcp?eager=1', { method: 'GET' });
    if (!response.ok) {
      throw new Error(await readErrorMessage(response));
    }
    const data = (await response.json()) as { servers?: McpServerSummary[] };
    const servers = data.servers ?? [];
    if (servers.length === 0) {
      addSystem(
        'No MCP servers configured. Add a `mcpServers` block to `~/.locopilot/mcp.json` to get started.'
      );
      return;
    }
    addSystem(
      [
        'MCP servers (from ~/.locopilot/mcp.json):',
        ...servers.flatMap(formatMcpServer),
        '\nUse /mcp reload after editing mcp.json to apply changes.',
        'Use /mcp auth <server> to re-authenticate an OAuth-protected server.',
      ].join('\n')
    );
  } catch (err) {
    addSystem(`MCP list failed: ${describeError(err)}`);
  }
}

/** `/mcp [list|reload|auth <server>]`. */
export const mcpCommand: SlashCommandHandler = async (args, ctx) => {
  const [first = '', ...rest] = args.split(' ');
  const subCommand = first.toLowerCase();
  switch (subCommand) {
    case 'reload': {
      await reloadMcp(ctx);
      return;
    }
    case 'auth': {
      await authenticateMcp(rest.join(' ').trim(), ctx);
      return;
    }
    case '':
    case 'list': {
      await listMcp(ctx);
      return;
    }
    default: {
      ctx.addSystem(MCP_USAGE);
    }
  }
};
