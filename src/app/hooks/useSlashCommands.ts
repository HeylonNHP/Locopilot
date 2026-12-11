'use client';

import { useCallback } from 'react';

import { useChat } from '@/app/lib/chatStore';
import { classifySlashInput } from '@/services/slashCommands';

import type { SlashCommandContext, SlashCommandDeps } from './slashCommands/types';

import { SLASH_COMMAND_HANDLERS } from './slashCommands/registry';

export { COMPACTION_ABORT_KEY } from './slashCommands/abortKeys';
export type { SlashCommandDeps } from './slashCommands/types';

/**
 * Runs the /slash commands typed into the chat input.
 *
 * The hook only parses the input and looks the command up: each command's
 * behaviour is a handler in `./slashCommands/` (one module per command that
 * needs more than a line or two), registered by name in
 * `./slashCommands/registry.ts`.
 */
export function useSlashCommands({
  refs,
  isCurrentSessionStreaming,
  compactingSessionsRef,
  isGeneratingTitleRef,
  abortControllersRef,
  setCompactingSessions,
  setIsGeneratingTitle,
  onOpenSettings,
  loadSessions,
  loadSessionMessages,
  sendChatMessage,
}: SlashCommandDeps) {
  const { dispatch } = useChat();

  const handleSlashCommand = useCallback(
    async (message: string) => {
      const addSystem = (content: string) =>
        dispatch({ type: 'ADD_MESSAGE', message: { role: 'system', content } });

      const route = classifySlashInput(message);
      if (route.kind !== 'command') {
        // Unreachable from the composer: `useSendHandler` only routes input
        // that `classifySlashInput` calls a command. Kept as a guard so a
        // caller that skips that check is answered rather than ignored.
        const typed =
          route.kind === 'unknown-command' ? route.name : message.trim().slice(1).split(/\s/)[0];
        addSystem(`Unknown command: /${typed ?? ''}. Type /help for available commands.`);
        return;
      }

      // Built per command, so a handler sees the values of this render.
      const ctx: SlashCommandContext = {
        refs,
        isCurrentSessionStreaming,
        compactingSessionsRef,
        isGeneratingTitleRef,
        abortControllersRef,
        setCompactingSessions,
        setIsGeneratingTitle,
        onOpenSettings,
        loadSessions,
        loadSessionMessages,
        sendChatMessage,
        dispatch,
        addSystem,
      };
      await SLASH_COMMAND_HANDLERS[route.name](route.args, ctx);
    },
    [
      dispatch,
      refs,
      isCurrentSessionStreaming,
      compactingSessionsRef,
      isGeneratingTitleRef,
      abortControllersRef,
      setCompactingSessions,
      setIsGeneratingTitle,
      onOpenSettings,
      loadSessions,
      loadSessionMessages,
      sendChatMessage,
    ]
  );

  return { handleSlashCommand };
}
