import { describeError, isAbortError } from '@/util/error';

import type { SlashCommandContext, SlashCommandHandler } from './types';

import { COMPACTION_ABORT_KEY } from './abortKeys';
import {
  hasSelectedModel,
  isVisibleSessionCompacting,
  postJson,
  readErrorMessage,
  requireLoadedTranscript,
} from './shared';

const DEFAULT_DUMP_FILE_NAME = 'locopilot-history.md';

/** The file name a `Content-Disposition` header names, or the default. */
export function parseDownloadFileName(contentDisposition: string | null): string {
  if (!contentDisposition) {
    return DEFAULT_DUMP_FILE_NAME;
  }

  const filenameStarMatch = contentDisposition.match(/filename\*=utf-8''([^;]+)/i);
  const filenameMatch = contentDisposition.match(/filename="?([^";]+)"?/i);
  const encodedName = filenameStarMatch?.[1] ?? filenameMatch?.[1];

  if (!encodedName) {
    return DEFAULT_DUMP_FILE_NAME;
  }

  try {
    return decodeURIComponent(encodedName);
  } catch {
    return encodedName;
  }
}

/** Saves `content` as a markdown file through the browser's download. */
function triggerDownload(content: string, fileName: string): void {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const downloadUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');

  anchor.href = downloadUrl;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';

  document.body.append(anchor);
  anchor.click();
  anchor.remove();

  globalThis.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
}

/** Reports why `/dump` cannot run now, or returns true when it can. */
function canDump(ctx: SlashCommandContext): boolean {
  if (!requireLoadedTranscript(ctx)) return false;
  const { addSystem, isCurrentSessionStreaming, isGeneratingTitleRef } = ctx;
  if (isCurrentSessionStreaming) {
    addSystem('Stop the current response before running /dump.');
    return false;
  }
  if (isVisibleSessionCompacting(ctx)) {
    addSystem('Wait for compaction to finish before running /dump.');
    return false;
  }
  if (isGeneratingTitleRef.current) {
    addSystem('Wait for title generation to finish before running /dump.');
    return false;
  }
  if (!hasSelectedModel(ctx)) {
    addSystem('Select a model before running /dump.');
    return false;
  }
  return true;
}

/** `/dump`: downloads the conversation, with tool details, as markdown. */
export const dumpCommand: SlashCommandHandler = async (_args, ctx) => {
  if (!canDump(ctx)) return;
  const { addSystem, refs, abortControllersRef } = ctx;

  // Register an AbortController under a sentinel key so the Stop
  // button can cancel /dump alongside chat streams.
  const abortController = new AbortController();
  abortControllersRef.current.set(COMPACTION_ABORT_KEY, abortController);
  try {
    const response = await postJson(
      '/api/dump',
      {
        messages: refs.messagesRef.current,
        model: refs.modelRef.current,
        providerId: refs.activeProviderIdRef.current,
        baseUrl: refs.baseUrlRef.current,
        sessionId: refs.sessionIdRef.current,
      },
      abortController.signal
    );

    if (!response.ok) {
      throw new Error(await readErrorMessage(response));
    }
    if (abortController.signal.aborted) {
      return;
    }

    const markdown = await response.text();
    const fileName = parseDownloadFileName(response.headers.get('content-disposition'));
    triggerDownload(markdown, fileName);
  } catch (err) {
    if (!isAbortError(err)) {
      addSystem(`Conversation dump failed: ${describeError(err)}`);
    }
  } finally {
    if (abortControllersRef.current.get(COMPACTION_ABORT_KEY) === abortController) {
      abortControllersRef.current.delete(COMPACTION_ABORT_KEY);
    }
  }
};
