import { formatSlashCommandHelp } from '@/services/slashCommands';
import { buildToolUseNudge } from '@/services/toolUseNudge';

import type { SlashCommandRegistry } from './types';

import { clearImagesCommand } from './clearImages';
import { compactCommand } from './compact';
import { ctxCommand } from './ctx';
import { dumpCommand } from './dump';
import { mcpCommand } from './mcp';
import { modelCommand } from './model';
import { deleteCommand, newCommand, sessionsCommand } from './sessions';
import { titleCommand } from './title';

/**
 * The handler for every slash command. The names, descriptions and help text
 * live in `src/services/slashCommands.ts`; this maps each name to what it
 * does. Typed as a `Record` over the names, so the compiler rejects a command
 * without a handler and a handler without a command.
 */
export const SLASH_COMMAND_HANDLERS: SlashCommandRegistry = {
  // Generated from the shared command table so /help cannot drift from
  // the registry or the autocomplete list.
  help: (_args, { addSystem }) => addSystem(formatSlashCommandHelp()),
  clear: (_args, { dispatch }) => dispatch({ type: 'CLEAR_MESSAGES' }),
  'clear-images': clearImagesCommand,
  new: newCommand,
  settings: (_args, { addSystem, onOpenSettings }) => {
    onOpenSettings();
    addSystem('Settings opened.');
  },
  sessions: sessionsCommand,
  delete: deleteCommand,
  model: modelCommand,
  compact: compactCommand,
  title: titleCommand,
  dump: dumpCommand,
  nudge: (_args, { refs, sendChatMessage }) =>
    sendChatMessage(buildToolUseNudge(refs.yoloRef.current)),
  mcp: mcpCommand,
  ctx: ctxCommand,
};
