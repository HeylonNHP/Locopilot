/**
 * The web search engines Locopilot knows, and the ONE rule for putting them in
 * order. It has NO imports, on purpose (the same reason as `compactionRule.ts`):
 * the server needs it to decide which engine to try, the config route needs it
 * to validate a save, and the Settings page needs it to draw the list, and the
 * page must not pull the search tool (axios, cheerio, a browser) into its bundle.
 *
 * Two lists describe the user's choice:
 *   - `engineOrder`: every engine, in the order to TRY them (first = preferred).
 *   - `disabledEngines`: engines that must never be tried, whatever their place.
 *
 * To add an engine later: add one entry to `SEARCH_ENGINES` and one case to the
 * tool's engine switch. A saved `engineOrder` that does not mention the new
 * engine still works: `normaliseEngineOrder` puts it at the end, so it shows up
 * in Settings and is tried last, with no config migration.
 */

export interface SearchEngineInfo {
  /** Stable id stored in `config.json`. Never rename one. */
  readonly id: string;
  /** Name shown in Settings and in progress lines. */
  readonly label: string;
  /** One line under the name in Settings: what it needs and where queries go. */
  readonly note: string;
}

export const SEARCH_ENGINES = [
  {
    id: 'duckduckgo',
    label: 'DuckDuckGo',
    note: 'No key needed. Reads DuckDuckGo’s web page, which can answer with a bot check and block searches for a while.',
  },
  {
    id: 'ollama',
    label: 'Ollama web search',
    note: 'Uses the API key of your Ollama Cloud provider (ollama.com). Search queries are sent to Ollama’s servers, which may be outside Australia. Free accounts have limits Ollama does not publish.',
  },
] as const satisfies readonly SearchEngineInfo[];

export type SearchEngineId = (typeof SEARCH_ENGINES)[number]['id'];

export const SEARCH_ENGINE_IDS: readonly SearchEngineId[] = SEARCH_ENGINES.map((e) => e.id);

/** The order a config with no `engineOrder` gets: DuckDuckGo first, as before. */
export const DEFAULT_ENGINE_ORDER: readonly SearchEngineId[] = ['duckduckgo', 'ollama'];

export function isSearchEngineId(value: unknown): value is SearchEngineId {
  return typeof value === 'string' && (SEARCH_ENGINE_IDS as readonly string[]).includes(value);
}

export function searchEngineLabel(id: string): string {
  return SEARCH_ENGINES.find((e) => e.id === id)?.label ?? id;
}

/**
 * The full priority order for whatever was stored: the stored ids that are
 * still known, in stored order, each once, then every known engine the stored
 * list did not mention, in catalogue order. Anything that is not a list (a
 * hand-edited file, an absent field) gives the default order.
 */
export function normaliseEngineOrder(stored: unknown): SearchEngineId[] {
  const seen = new Set<SearchEngineId>();
  const order: SearchEngineId[] = [];
  const add = (id: unknown): void => {
    if (isSearchEngineId(id) && !seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
  };
  if (Array.isArray(stored)) {
    for (const id of stored) add(id);
  }
  for (const id of Array.isArray(stored) ? SEARCH_ENGINE_IDS : DEFAULT_ENGINE_ORDER) add(id);
  return order;
}

/** The engines to actually try, in order: the full order minus the disabled ones. */
export function activeSearchEngines(order: unknown, disabled: unknown): SearchEngineId[] {
  const off = new Set<string>(Array.isArray(disabled) ? disabled.map(String) : []);
  return normaliseEngineOrder(order).filter((id) => !off.has(id));
}

/**
 * Check a list of engine ids from a request. Returns the problem in plain
 * words, or `null` when the list is fine. A list that names an unknown engine
 * or the same engine twice is refused, not repaired: a repair would hide a
 * typo in a hand-written request.
 */
export function engineListProblem(value: unknown, field: string): string | null {
  if (!Array.isArray(value)) {
    return `'${field}' must be an array of search engine ids`;
  }
  const seen = new Set<string>();
  for (const id of value) {
    if (!isSearchEngineId(id)) {
      return `'${field}' names an unknown search engine (${JSON.stringify(id)}). Known engines: ${SEARCH_ENGINE_IDS.join(', ')}`;
    }
    if (seen.has(id)) {
      return `'${field}' lists '${id}' more than once`;
    }
    seen.add(id);
  }
  return null;
}

/** Move `id` one place earlier (`-1`) or later (`1`) in `order`. Other ids keep their places. */
export function moveEngine(
  order: readonly SearchEngineId[],
  id: SearchEngineId,
  delta: -1 | 1
): SearchEngineId[] {
  const from = order.indexOf(id);
  const to = from + delta;
  if (from === -1 || to < 0 || to >= order.length) return [...order];
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, id);
  return next;
}
