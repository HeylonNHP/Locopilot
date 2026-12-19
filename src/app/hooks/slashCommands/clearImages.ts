import type { ChatMessage } from '@/app/lib/chatStore';

import { IMAGE_TOKEN_ESTIMATE } from '@/constants';
import { describeError } from '@/util/error';

import type { SlashCommandHandler } from './types';

import { postJson, requireLoadedTranscript } from './shared';

/** The messages with their image attachments removed. */
export function stripImages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((m) => {
    if (m.images && m.images.length > 0) {
      const { images: _images, ...rest } = m;
      return rest as ChatMessage;
    }
    return m;
  });
}

/** How many images the messages carry, and on how many messages. */
export function countImages(messages: readonly ChatMessage[]): {
  images: number;
  messages: number;
} {
  let images = 0;
  let withImages = 0;
  for (const m of messages) {
    if (m.images && m.images.length > 0) {
      images += m.images.length;
      withImages += 1;
    }
  }
  return { images, messages: withImages };
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/**
 * `/clear-images`: removes every image attachment from the conversation on
 * screen — on the server first when it is saved, so the database agrees.
 */
export const clearImagesCommand: SlashCommandHandler = async (_args, ctx) => {
  const { addSystem, dispatch, isCurrentSessionStreaming, refs } = ctx;
  if (isCurrentSessionStreaming) {
    addSystem('Stop the current response before running /clear-images.');
    return;
  }

  if (!requireLoadedTranscript(ctx)) return;
  const currentMessages = refs.messagesRef.current;
  const sessionId = refs.sessionIdRef.current;
  const counted = countImages(currentMessages);
  let removedImages = counted.images;
  let removedMessages = counted.messages;

  if (removedImages === 0) {
    addSystem('No image attachments to clear.');
    return;
  }

  if (sessionId) {
    // Server-first: call API, then apply the server's cleaned messages
    try {
      const response = await postJson('/api/clear-images', { sessionId });
      if (!response.ok) {
        const errText = await response.text().catch(() => `HTTP ${response.status}`);
        addSystem(`Failed to clear images on server: ${errText}`);
        return;
      }
      const data = (await response.json().catch(() => null)) as {
        messages?: ChatMessage[];
        removedImages?: number;
        removedMessages?: number;
      } | null;
      if (data && Array.isArray(data.messages)) {
        removedImages = data.removedImages ?? removedImages;
        removedMessages = data.removedMessages ?? removedMessages;
        dispatch({ type: 'SET_MESSAGES', messages: data.messages });
      } else {
        // Fallback: server didn't return messages, strip client-side
        dispatch({ type: 'SET_MESSAGES', messages: stripImages(currentMessages) });
      }
    } catch (err) {
      addSystem(`Failed to clear images: ${describeError(err)}`);
      return;
    }
  } else {
    // No session ID (unsaved session) — strip client-side only
    dispatch({ type: 'SET_MESSAGES', messages: stripImages(currentMessages) });
  }

  const freedTokens = removedImages * IMAGE_TOKEN_ESTIMATE;
  addSystem(
    `🖼️ **Cleared image attachments:** ${plural(removedImages, 'image')} ` +
      `from ${plural(removedMessages, 'message')}. ` +
      `(~${freedTokens.toLocaleString()} tokens freed)`
  );
};
