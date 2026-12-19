/**
 * Context pruning for ONE history: the main chat's turn, or one sub-agent.
 * Runs the `manage_context` tool, the automatic safety net and the logging.
 * The rules are in `historyPruning.ts`.
 */

import type { ContextEvent, PrunablePart, PruneSource } from '@/types/contextPruning';

import type { ChatMessage } from './adapters/llmAdapter';

import {
  findPrunedCall,
  listPrunable,
  markItems,
  MAX_LISTED_ITEMS,
  MIN_ITEM_TOKENS,
  planAutoStub,
  type PrunableItem,
  reclaimableTokens,
  selectItems,
} from './historyPruning';
import { countMessageTokens } from './tokenizer';

export interface ContextPruningHost {
  /** The live history. Marked messages are replaced in it, in place. */
  messages(): ChatMessage[];
  model(): string;
  /** Tokens the next request carries now. */
  usedTokens(): number;
  /** Where events go; must never throw. */
  record(event: ContextEvent): void;
  identity(): Partial<ContextEvent>;
  /** Marks changed: the owner saves them and drops stale token counts. */
  onChange?(): void;
}

export interface ContextPruningStats {
  modelPrunes: number;
  autoStubs: number;
  savedTokens: number;
}

const PART_LABEL: Record<PrunablePart, string> = {
  result: 'result of',
  arguments: 'arguments of',
  text: 'your reply text',
  thinking: 'your thinking',
};

function describeItem(item: PrunableItem): string {
  const what = item.tool ? `${PART_LABEL[item.part]} ${item.tool}` : PART_LABEL[item.part];
  return `${item.id} | ${what} | ~${item.savedTokens.toLocaleString('en-AU')} | ${item.preview}`;
}

function countParts(items: readonly PrunableItem[]): Record<string, number> {
  const counts: Record<string, number> = { result: 0, arguments: 0, text: 0, thinking: 0 };
  for (const item of items) counts[item.part] = (counts[item.part] ?? 0) + 1;
  return counts;
}

function parseIds(value: unknown): string[] {
  let ids = value;
  if (typeof ids === 'string') {
    try {
      ids = JSON.parse(ids);
    } catch {
      ids = (value as string).split(/[\s,]+/);
    }
  }
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && !!id) : [];
}

export class ContextPruning {
  readonly stats: ContextPruningStats = { modelPrunes: 0, autoStubs: 0, savedTokens: 0 };

  /** Reclaimable tokens per message object (marking one replaces the object). */
  private sizes = new WeakMap<ChatMessage, number>();
  private sizedFor = '';

  constructor(private readonly host: ContextPruningHost) {}

  private list(messages: ChatMessage[] = this.host.messages()): PrunableItem[] {
    const model = this.host.model();
    const items = listPrunable(messages, (message) => countMessageTokens(message, model));
    // The OpenAI-compatible adapter never sends thinking back, so removing it
    // there would free nothing real.
    return this.host.identity().provider === 'openai-compatible'
      ? items.filter((item) => item.part !== 'thinking' || item.pruned)
      : items;
  }

  private record(event: Omit<ContextEvent, 'model'>): void {
    this.host.record({ ...this.host.identity(), model: this.host.model(), ...event });
  }

  /**
   * Tokens the model could still free. Cached per message, because it runs on
   * every tool turn and tokenising a long history takes hundreds of ms.
   */
  reclaimable(): number {
    const model = this.host.model();
    if (model !== this.sizedFor) {
      this.sizes = new WeakMap();
      this.sizedFor = model;
    }
    return this.host.messages().reduce((total, message) => {
      let size = this.sizes.get(message);
      if (size === undefined) {
        size = reclaimableTokens(this.list([message]));
        this.sizes.set(message, size);
      }
      return total + size;
    }, 0);
  }

  /** The `manage_context` tool. Returns the text the model reads. */
  execute(args: { action?: unknown; ids?: unknown }): string {
    const items = this.list();
    if (args.action === 'list') return this.renderList(items);
    if (args.action !== 'prune' && args.action !== 'restore') {
      return '[Error: "action" must be "list", "prune" or "restore".]';
    }
    const selection = selectItems(items, parseIds(args.ids), args.action);
    if (!selection.ok) {
      this.record({ event: 'refused', source: 'model', detail: { action: args.action } });
      return `[Error: ${selection.error} Nothing was changed.]`;
    }
    const before = this.host.usedTokens();
    markItems(
      this.host.messages(),
      selection.items,
      args.action === 'prune' ? 'model' : null
    );
    const sign = args.action === 'prune' ? -1 : 1;
    this.record({
      event: args.action,
      source: 'model',
      itemCount: selection.items.length,
      tokensBefore: before,
      tokensAfter: Math.max(0, before + sign * selection.savedTokens),
      detail: countParts(selection.items),
    });
    if (args.action === 'prune') this.stats.modelPrunes += selection.items.length;
    this.stats.savedTokens -= sign * selection.savedTokens;
    this.host.onChange?.();
    return args.action === 'prune'
      ? `Removed ${selection.items.length} item(s) from your context, about ${selection.savedTokens.toLocaleString('en-AU')} tokens. action="restore" with the same ids brings them back until the history is compacted.`
      : `Restored ${selection.items.length} item(s), about ${selection.savedTokens.toLocaleString('en-AU')} tokens.`;
  }

  private renderList(items: PrunableItem[]): string {
    const open = items
      .filter((item) => !item.pruned && item.savedTokens >= MIN_ITEM_TOKENS)
      .sort((a, b) => b.savedTokens - a.savedTokens);
    const removed = items.filter((item) => item.pruned);
    this.record({ event: 'list', source: 'model', itemCount: open.length });
    const lines =
      open.length === 0
        ? [`Nothing worth removing: no item of ${MIN_ITEM_TOKENS} tokens or more is left.`]
        : [
            'id | what | estimated tokens saved | starts with',
            ...open.slice(0, MAX_LISTED_ITEMS).map(describeItem),
          ];
    if (open.length > MAX_LISTED_ITEMS) {
      lines.push(`(${open.length - MAX_LISTED_ITEMS} smaller items not shown.)`);
    }
    if (removed.length > 0) {
      lines.push(
        '',
        `Already removed (can be restored): ${removed.map((item) => item.id).join(', ')}`
      );
    }
    return lines.join('\n');
  }

  /**
   * Before compaction: remove the oldest large tool results if that alone gets
   * under the target. Returns the tokens saved; 0 means nothing was changed.
   */
  autoStub(usedTokens: number, triggerTokens: number): number {
    const model = this.host.model();
    const plan = planAutoStub(
      this.host.messages(),
      (message) => countMessageTokens(message, model),
      usedTokens,
      triggerTokens
    );
    if (plan.items.length === 0) {
      this.record({ event: 'auto_stub_skipped', source: 'auto', tokensBefore: usedTokens });
      return 0;
    }
    markItems(this.host.messages(), plan.items, 'auto');
    this.stats.autoStubs += plan.items.length;
    this.stats.savedTokens += plan.savedTokens;
    this.record({
      event: 'auto_stub',
      source: 'auto',
      itemCount: plan.items.length,
      tokensBefore: usedTokens,
      tokensAfter: usedTokens - plan.savedTokens,
      detail: countParts(plan.items),
    });
    this.host.onChange?.();
    return plan.savedTokens;
  }

  /** Call before a tool runs: logs a repeat of a call whose result was removed. */
  noteCall(name: string, args: unknown): void {
    const source: PruneSource | undefined = findPrunedCall(this.host.messages(), name, args);
    if (source) this.record({ event: 'refetch', source, detail: { tool: name } });
  }
}
