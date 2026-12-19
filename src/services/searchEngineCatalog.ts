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
 * tool's engine switch, and its place in `DEFAULT_ENGINE_ORDER`. A saved
 * `engineOrder` that does not mention the new engine still works, with no config
 * migration: `normaliseEngineOrder` puts it after the engine that precedes it in
 * the default order.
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
    id: 'tavily',
    label: 'Tavily',
    note: 'No key needed: keyless mode has a free hourly allowance per network address. Set TAVILY_API_KEY in the environment for your own account (1,000 free searches a month). Search queries are sent to Tavily’s servers, which may be outside Australia.',
  },
  {
    id: 'keenable',
    label: 'Keenable',
    note: 'No key needed: the public endpoint allows 1,000 requests an hour per network address and reports the budget in its reply headers. Intended for personal use — check its terms before commercial use. Search queries are sent to Keenable’s servers, which may be outside Australia.',
  },
  {
    id: 'ollama',
    label: 'Ollama web search',
    note: 'Uses the API key of your Ollama Cloud provider (ollama.com). Search queries are sent to Ollama’s servers, which may be outside Australia. Free accounts have limits Ollama does not publish.',
  },
  {
    id: 'marginalia',
    label: 'Marginalia',
    note: 'Keyless with a shared “public” quota that is often saturated; a free personal non-commercial key is available by emailing contact@marginalia-search.com, then set MARGINALIA_API_KEY in the environment. Results are licensed CC-BY-NC-SA. Search queries are sent to Marginalia’s servers, which may be outside Australia.',
  },
  {
    id: 'mwmbl',
    label: 'Mwmbl',
    note: 'No key needed: 1,000 requests a month, anonymously and per network address. Small independent index, so thin on commercial and news queries. Set MWMBL_API_KEY in the environment for the 2,000-a-month free key. Search queries are sent to Mwmbl’s servers, which may be outside Australia.',
  },
  {
    id: 'freeserp',
    label: 'FreeSerp',
    note: 'No key needed: queries go to a free third-party service of unknown longevity (a one-man operation) that may vanish without notice. Search queries are sent to its servers, which may be outside Australia.',
  },
] as const satisfies readonly SearchEngineInfo[];

export type SearchEngineId = (typeof SEARCH_ENGINES)[number]['id'];

export const SEARCH_ENGINE_IDS: readonly SearchEngineId[] = SEARCH_ENGINES.map((e) => e.id);

/** The order a config with no `engineOrder` gets. Every engine must be in it. */
/**
 * Quality first, thin-index last: Mwmbl and FreeSerp are both small or
 * unproven indexes and keep the last two places; Marginalia goes before them
 * (it is a real index, but the shared `public` quota is usually saturated).
 */
export const DEFAULT_ENGINE_ORDER: readonly SearchEngineId[] = [
  'duckduckgo',
  'tavily',
  'keenable',
  'ollama',
  'marginalia',
  'mwmbl',
  'freeserp',
];

export function isSearchEngineId(value: unknown): value is SearchEngineId {
  return typeof value === 'string' && (SEARCH_ENGINE_IDS as readonly string[]).includes(value);
}

export function searchEngineLabel(id: string): string {
  return SEARCH_ENGINES.find((e) => e.id === id)?.label ?? id;
}

/**
 * The full priority order for whatever was stored: the stored ids that are
 * still known, in stored order, each once. Every engine the stored list did not
 * mention is then inserted after the nearest engine that precedes it in the
 * default order, or at the end when there is none, so the stored engines keep
 * their relative order. Anything that is not a list (a hand-edited file, an
 * absent field) gives the default order.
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
  DEFAULT_ENGINE_ORDER.forEach((id, index) => {
    if (seen.has(id)) return;
    const before = DEFAULT_ENGINE_ORDER.slice(0, index).findLast((other) => seen.has(other));
    order.splice(before === undefined ? order.length : order.indexOf(before) + 1, 0, id);
    seen.add(id);
  });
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
