import type { Dispatch, SetStateAction } from 'react';

import type { StableRefs, WritableRef } from '@/app/hooks/useStableRefs';
import type { ChatAction } from '@/app/lib/chatStore';
import type { SlashCommandName } from '@/services/slashCommands';

/** What the page hands `useSlashCommands`: state, refs and loaders. */
export interface SlashCommandDeps {
  refs: StableRefs;
  isCurrentSessionStreaming: boolean;
  compactingSessionsRef: WritableRef<ReadonlySet<number>>;
  isGeneratingTitleRef: WritableRef<boolean>;
  abortControllersRef: WritableRef<Map<number, AbortController>>;
  setCompactingSessions: Dispatch<SetStateAction<ReadonlySet<number>>>;
  setIsGeneratingTitle: Dispatch<SetStateAction<boolean>>;
  onOpenSettings: () => void;
  loadSessions: () => Promise<void>;
  /** Reloads a conversation from the database without changing the view. */
  loadSessionMessages: (
    sessionId: number,
    allowEmptyWhileStreaming?: boolean,
    options?: { keepCurrentSession?: boolean }
  ) => Promise<void>;
  sendChatMessage: (message: string) => Promise<void>;
}

/**
 * Everything one command run may use. Built fresh for every command, so a
 * handler always sees the current `isCurrentSessionStreaming`.
 */
export interface SlashCommandContext extends SlashCommandDeps {
  dispatch: Dispatch<ChatAction>;
  /** Adds a system notice to the conversation on screen. */
  addSystem: (content: string) => void;
}

/** One command. `args` is the trimmed text after the command name. */
export type SlashCommandHandler = (args: string, ctx: SlashCommandContext) => Promise<void> | void;

/**
 * One handler per command name. A `Record` over `SlashCommandName` makes the
 * compiler reject a command in the table without a handler, and a handler for
 * a name the table does not have.
 */
export type SlashCommandRegistry = Readonly<Record<SlashCommandName, SlashCommandHandler>>;
