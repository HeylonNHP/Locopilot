/**
 * Context pruning: the pure rules. What can be removed from what a model is
 * sent, how an item is named, and what the model sees in its place.
 *
 * Nothing here deletes anything. A message gets a `pruned` mark, and
 * {@link applyPruning} is the one projection that turns a marked message into
 * what is sent and counted. Messages are never added, removed or reordered, so
 * every tool call keeps its result.
 */

import type { PrunablePart, PruneMark, PruneSource } from '@/types/contextPruning';

import type { ChatMessage } from './adapters/llmAdapter';

import { SUMMARY_PREAMBLE } from './compact/constants';
import { stripSpecialTokens } from './textUtils';

export const MANAGE_CONTEXT_TOOL = 'manage_context';

/** An item smaller than this is not offered: its stub would save little. */
export const MIN_ITEM_TOKENS = 100;
/** A prune call that saves less than this is refused (it costs the prompt cache). */
export const MIN_PRUNE_SAVING_TOKENS = 500;
/** How many items `list` returns, largest first. */
export const MAX_LISTED_ITEMS = 40;
/** A tool argument string longer than this is replaced; shorter ones are kept. */
export const KEEP_ARGUMENT_CHARS = 200;
/** The automatic safety net never touches this many of the newest tool results. */
export const AUTO_STUB_KEEP_RECENT = 3;
/** Nor a result smaller than this. */
export const AUTO_STUB_MIN_ITEM_TOKENS = 1000;
/** It acts only if it can bring usage down to this share of the trigger. */
export const AUTO_STUB_TARGET_RATIO = 0.75;

/** Start of the recent-files stub (`compact/recentFilesRender.ts`); pinned by a test. */
export const RECENT_FILES_PREFIX = '[Recent files:';
/** Tool results the automatic safety net leaves alone: they are instructions. */
const AUTO_STUB_EXCLUDED_TOOLS: ReadonlySet<string> = new Set(['load_skill']);

export type CountTokens = (message: ChatMessage) => number;

export interface PrunableItem {
  /** `<position>.<part>-<hash>`: refused if the history under it has changed. */
  id: string;
  /** Position in the history, not counting system messages; 1-based. */
  position: number;
  index: number;
  part: PrunablePart;
  /** The tool's name for a result or arguments. */
  tool?: string | undefined;
  /** Estimated tokens saved by removing it. */
  savedTokens: number;
  /** A short, single-line reminder of what it is. */
  preview: string;
  pruned: PruneSource | undefined;
}

function hash(text: string): string {
  let value = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    value = Math.imul(value ^ (text.codePointAt(i) ?? 0), 0x01000193) >>> 0;
  }
  return value.toString(16).padStart(8, '0');
}

/**
 * What makes a message the same message before and after it is saved: the
 * database strips special tokens and may give every row a new id.
 */
export function messageKey(message: ChatMessage): string {
  const clean = (text: string | undefined) => stripSpecialTokens(text ?? '').trim();
  // Names and arguments too: a provider may send no call ids, or repeat them.
  const calls = (message.tool_calls ?? [])
    .map(
      (call) =>
        `${call.id ?? ''}:${call.function.name}:${clean(JSON.stringify(call.function.arguments))}`
    )
    .join(',');
  return hash(
    `${message.role}|${message.tool_call_id ?? ''}|${calls}|${clean(message.content)}|${clean(message.thinking)}`
  );
}

function argumentsObject(args: unknown): Record<string, unknown> | null {
  let value = args;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Long argument strings replaced; names, paths and commands stay readable. */
function stubArguments(args: unknown): Record<string, unknown> {
  const parsed = argumentsObject(args);
  if (!parsed) return { removed_from_context: true };
  return Object.fromEntries(
    Object.entries(parsed).map(([key, value]) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      return text !== undefined && text.length > KEEP_ARGUMENT_CHARS
        ? [key, `[removed from context: ${text.length} characters]`]
        : [key, value];
    })
  );
}

function toolNameFor(messages: readonly ChatMessage[], index: number): string | undefined {
  const id = messages[index]?.tool_call_id;
  for (let i = index - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'assistant' && message.tool_calls) {
      return message.tool_calls.find((call) => call.id === id)?.function.name;
    }
  }
  return undefined;
}

/** The stub a removed result is replaced by. */
export function resultStub(source: PruneSource, characters: number): string {
  const who = source === 'model' ? 'by you' : 'automatically to free room';
  return `[This tool result was removed from context ${who} (${characters} characters). Run the tool again if you need it.]`;
}

const TEXT_STUB = '[Earlier reply removed from context to free room.]';

/**
 * The message as a model is sent it and as it is counted. The same object when
 * nothing is marked.
 */
export function applyPruning(message: ChatMessage): ChatMessage {
  const parts = message.pruned?.parts;
  if (!parts) return message;
  const sent: ChatMessage = { ...message };
  delete sent.pruned;
  if (parts.result && sent.role === 'tool') {
    sent.content = resultStub(parts.result, message.content.length);
    delete sent.images;
  }
  if (parts.text && sent.role === 'assistant') sent.content = TEXT_STUB;
  if (parts.thinking) delete sent.thinking;
  if (parts.arguments && sent.tool_calls) {
    sent.tool_calls = sent.tool_calls.map((call) => ({
      ...call,
      function: {
        ...call.function,
        arguments: stubArguments(call.function.arguments) as typeof call.function.arguments,
      },
    })) as NonNullable<ChatMessage['tool_calls']>;
  }
  return sent;
}

/** Every marked message replaced by what it is sent as (used before compaction). */
export function materialisePruning(messages: ChatMessage[]): ChatMessage[] {
  return messages.some((message) => message.pruned) ? messages.map(applyPruning) : messages;
}

/** Rows that are the model's only record of something, or are not the model's. */
function isProtected(message: ChatMessage): boolean {
  if (message.role === 'user' || message.role === 'system') return true;
  // Both are assistant rows. A tool result that merely starts with the same
  // words (a `cat` of this file) is an ordinary result.
  return (
    message.role === 'assistant' &&
    (message.content.startsWith(SUMMARY_PREAMBLE) ||
      message.content.startsWith(RECENT_FILES_PREFIX))
  );
}

function presentParts(message: ChatMessage): PrunablePart[] {
  if (message.role === 'tool') return ['result'];
  if (message.role !== 'assistant') return [];
  const parts: PrunablePart[] = [];
  if (message.content.trim()) parts.push('text');
  if (message.thinking) parts.push('thinking');
  if (message.tool_calls?.length) parts.push('arguments');
  return parts;
}

function previewOf(message: ChatMessage, part: PrunablePart): string {
  const text =
    part === 'thinking'
      ? (message.thinking ?? '')
      : part === 'arguments'
        ? JSON.stringify(message.tool_calls?.map((call) => call.function.arguments))
        : message.content;
  const line = text.replaceAll(/\s+/g, ' ').trim();
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

/**
 * Every part that can be, or has been, removed. `count` estimates a message
 * AS GIVEN (it must not apply pruning itself to the marks passed to it, which
 * it does not need to: the projected message carries none).
 */
export function listPrunable(messages: readonly ChatMessage[], count: CountTokens): PrunableItem[] {
  const items: PrunableItem[] = [];
  let position = 0;
  messages.forEach((message, index) => {
    if (message.role === 'system') return;
    position += 1;
    if (isProtected(message)) return;
    const key = messageKey(message);
    for (const part of presentParts(message)) {
      const pruned = message.pruned?.parts[part];
      const kept = { ...message.pruned?.parts };
      delete kept[part];
      const without = applyPruning({ ...message, pruned: { parts: kept } });
      const removed = applyPruning({ ...message, pruned: { parts: { ...kept, [part]: 'model' } } });
      const savedTokens = Math.max(0, count(without) - count(removed));
      items.push({
        id: `${position}.${part}-${key.slice(0, 4)}`,
        position,
        index,
        part,
        tool:
          part === 'result'
            ? toolNameFor(messages, index)
            : part === 'arguments'
              ? message.tool_calls?.map((call) => call.function.name).join(', ')
              : undefined,
        savedTokens,
        preview: previewOf(message, part),
        pruned,
      });
    }
  });
  return items;
}

function withMark(message: ChatMessage, mark: PruneMark): ChatMessage {
  const next = { ...message };
  if (Object.keys(mark.parts).length === 0) delete next.pruned;
  else next.pruned = mark;
  return next;
}

/** Mark the items, replacing (never mutating) the messages in the array. */
export function markItems(
  messages: ChatMessage[],
  items: readonly PrunableItem[],
  source: PruneSource | null
): void {
  for (const item of items) {
    const message = messages[item.index]!;
    const parts = { ...message.pruned?.parts };
    if (source === null) delete parts[item.part];
    else parts[item.part] = source;
    messages[item.index] = withMark(message, { parts });
  }
}

export type Selection =
  | { ok: true; items: PrunableItem[]; savedTokens: number }
  | { ok: false; error: string };

/** Resolve ids for a prune or a restore. All or nothing. */
export function selectItems(
  items: readonly PrunableItem[],
  ids: readonly string[],
  action: 'prune' | 'restore'
): Selection {
  const byId = new Map(items.map((item) => [item.id, item]));
  const unique = [...new Set(ids)];
  if (unique.length === 0) return { ok: false, error: 'No ids were given.' };
  const unknown = unique.filter((id) => !byId.has(id));
  if (unknown.length > 0) {
    return {
      ok: false,
      error: `Unknown or out-of-date ids: ${unknown.join(', ')}. Call action="list" again and use the ids it returns.`,
    };
  }
  const chosen = unique
    .map((id) => byId.get(id)!)
    .filter((item) => (action === 'prune' ? !item.pruned : item.pruned));
  if (chosen.length === 0) {
    return {
      ok: false,
      error:
        action === 'prune'
          ? 'Everything named is already removed.'
          : 'Nothing named is currently removed.',
    };
  }
  const savedTokens = chosen.reduce((sum, item) => sum + item.savedTokens, 0);
  if (action === 'prune' && savedTokens < MIN_PRUNE_SAVING_TOKENS) {
    return {
      ok: false,
      error: `This would save only about ${savedTokens} tokens. The minimum is ${MIN_PRUNE_SAVING_TOKENS}, because editing earlier history costs the provider's prompt cache. Name more items in one call.`,
    };
  }
  return { ok: true, items: chosen, savedTokens };
}

/** Tokens the model could still free by naming items. */
export function reclaimableTokens(items: readonly PrunableItem[]): number {
  return items
    .filter((item) => !item.pruned && item.savedTokens >= MIN_ITEM_TOKENS)
    .reduce((sum, item) => sum + item.savedTokens, 0);
}

/**
 * The safety net before compaction: the oldest large tool results, only as many
 * as needed to get `usedTokens` down to `AUTO_STUB_TARGET_RATIO` of the
 * trigger. Empty when that cannot be reached, so compaction sees everything.
 */
export function planAutoStub(
  messages: readonly ChatMessage[],
  count: CountTokens,
  usedTokens: number,
  triggerTokens: number
): { items: PrunableItem[]; savedTokens: number } {
  const none = { items: [], savedTokens: 0 };
  const results = listPrunable(messages, count).filter((item) => item.part === 'result');
  const target = Math.floor(triggerTokens * AUTO_STUB_TARGET_RATIO);
  const chosen: PrunableItem[] = [];
  let savedTokens = 0;
  for (const item of results.slice(0, -AUTO_STUB_KEEP_RECENT)) {
    if (usedTokens - savedTokens <= target) break;
    if (item.pruned || item.savedTokens < AUTO_STUB_MIN_ITEM_TOKENS) continue;
    if (item.tool && AUTO_STUB_EXCLUDED_TOOLS.has(item.tool)) continue;
    chosen.push(item);
    savedTokens += item.savedTokens;
  }
  return usedTokens - savedTokens <= target ? { items: chosen, savedTokens } : none;
}

/** Equal whatever order the parts were marked in. */
function sameMark(a: PruneMark | undefined, b: PruneMark | undefined): boolean {
  const canonical = (mark: PruneMark | undefined) =>
    JSON.stringify(Object.entries(mark?.parts ?? {}).sort(([x], [y]) => x.localeCompare(y)));
  return canonical(a) === canonical(b);
}

/**
 * Give `target` the marks of `source` (restores included) for every message
 * the two share. Messages are matched by {@link messageKey}, identical ones in
 * order. Returns the same array when nothing changes.
 */
export function syncPruneMarks(
  source: readonly ChatMessage[],
  target: ChatMessage[]
): ChatMessage[] {
  // The common case, every turn: nothing to copy, so hash nothing.
  if (![source, target].some((list) => list.some((message) => message.pruned))) return target;
  const marks = new Map<string, (PruneMark | undefined)[]>();
  for (const message of source) {
    if (message.role === 'system') continue;
    const key = messageKey(message);
    const queue = marks.get(key);
    if (queue) queue.push(message.pruned);
    else marks.set(key, [message.pruned]);
  }
  let changed = false;
  const next = target.map((message) => {
    const queue = marks.get(messageKey(message));
    if (!queue || queue.length === 0) return message;
    const mark = queue.shift();
    if (sameMark(mark, message.pruned)) return message;
    changed = true;
    return withMark(message, mark ?? { parts: {} });
  });
  return changed ? next : target;
}

/** `name:JSON(arguments)`, the same shape the repeat-call guard uses. */
function fingerprint(name: string, args: unknown): string {
  return `${name}:${JSON.stringify(argumentsObject(args) ?? args)}`;
}

/** Whether this call was made before and its result has since been removed. */
export function findPrunedCall(
  messages: readonly ChatMessage[],
  name: string,
  args: unknown
): PruneSource | undefined {
  if (name === MANAGE_CONTEXT_TOOL) return undefined;
  const wanted = fingerprint(name, args);
  let ids = new Set<string>();
  let found: PruneSource | undefined;
  for (const message of messages) {
    if (message.role === 'assistant' && message.tool_calls) {
      ids = new Set(
        message.tool_calls
          .filter((call) => fingerprint(call.function.name, call.function.arguments) === wanted)
          .map((call) => call.id)
      );
    } else if (message.role === 'tool' && ids.has(message.tool_call_id ?? '')) {
      // The LATEST matching call decides: a re-run result is in context again.
      found = message.pruned?.parts.result;
    }
  }
  return found;
}
