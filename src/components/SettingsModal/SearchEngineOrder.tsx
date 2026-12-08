'use client';

import type { ProviderConfig } from '@/types/chatConfig';

import {
  moveEngine,
  SEARCH_ENGINES,
  type SearchEngineId,
  searchEngineLabel,
} from '@/services/searchEngineCatalog';

interface SearchEngineOrderProps {
  /** Every engine, in the order to try them. */
  order: readonly SearchEngineId[];
  /** Engines that must never be tried. */
  disabled: readonly string[];
  /** Only the ADDRESSES are read (never a key), to say whether Ollama has a provider to use. */
  providers: readonly ProviderConfig[];
  onChange: (next: { order: SearchEngineId[]; disabled: string[] }) => void;
}

function hasOllamaCloudProvider(providers: readonly ProviderConfig[]): boolean {
  return providers.some((p) => {
    try {
      const host = new URL(p.baseUrl).hostname.toLowerCase();
      return host === 'ollama.com' || host.endsWith('.ollama.com');
    } catch {
      return false;
    }
  });
}

/**
 * The search engines in the order Locopilot tries them. The first enabled
 * engine is asked first; the next is asked only if it fails (a bot check, a
 * refused key, a rate limit, no key set up). An engine that answers with no
 * results counts as an answer. Adding an engine to the catalogue adds a row
 * here with no change to this component.
 */
export default function SearchEngineOrder({
  order,
  disabled,
  providers,
  onChange,
}: SearchEngineOrderProps) {
  const enabledCount = order.filter((id) => !disabled.includes(id)).length;
  const ollamaHasProvider = hasOllamaCloudProvider(providers);

  const setEnabled = (id: SearchEngineId, enabled: boolean) => {
    const next = enabled ? disabled.filter((d) => d !== id) : [...disabled, id];
    onChange({ order: [...order], disabled: next });
  };

  return (
    <div className="settings-row">
      <span className="settings-label" id="settings-search-engines-label">
        Web Search: Search Engines (tried top to bottom)
      </span>
      <ol className="search-engine-list" aria-labelledby="settings-search-engines-label">
        {order.map((id, index) => {
          const info = SEARCH_ENGINES.find((e) => e.id === id);
          const label = searchEngineLabel(id);
          const isOn = !disabled.includes(id);
          return (
            <li key={id} className="search-engine-item">
              <input
                id={`search-engine-${id}`}
                type="checkbox"
                checked={isOn}
                onChange={(e) => setEnabled(id, e.target.checked)}
              />
              <div className="search-engine-text">
                <label htmlFor={`search-engine-${id}`} className="font-14 text-primary">
                  {index + 1}. {label}
                </label>
                <span className="font-12 text-secondary">{info?.note}</span>
                {id === 'ollama' && isOn && !ollamaHasProvider && (
                  <span className="font-12 search-engine-warning">
                    No provider on ollama.com is set up, so this engine will be skipped until you
                    add one.
                  </span>
                )}
              </div>
              <div className="search-engine-buttons">
                <button
                  type="button"
                  className="settings-btn-cancel"
                  aria-label={`Move ${label} earlier`}
                  disabled={index === 0}
                  onClick={() =>
                    onChange({ order: moveEngine(order, id, -1), disabled: [...disabled] })
                  }
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="settings-btn-cancel"
                  aria-label={`Move ${label} later`}
                  disabled={index === order.length - 1}
                  onClick={() =>
                    onChange({ order: moveEngine(order, id, 1), disabled: [...disabled] })
                  }
                >
                  ↓
                </button>
              </div>
            </li>
          );
        })}
      </ol>
      {enabledCount === 0 && (
        <span className="font-12 search-engine-warning" role="alert">
          Every engine is off, so web search will fail. Turn at least one on.
        </span>
      )}
    </div>
  );
}
