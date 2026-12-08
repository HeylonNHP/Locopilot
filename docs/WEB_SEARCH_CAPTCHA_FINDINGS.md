# `web_search` returns 0 results: DuckDuckGo bot check (investigation, 2026-12-08)

## Summary

`web_search` fails because DuckDuckGo answers Locopilot's searches with a bot
check (a CAPTCHA page). Locopilot then tells the model "results: 0" instead of
"blocked", so the model concludes the search backend is broken and falls back
to `fetch_url`.

## Evidence

- **Session 830** ("Australian Cyber Incidents"): every sub-agent's
  `web_search` hit the bot check on every query. The sub-agent traces
  (`messages.subagent_traces`) hold progress lines such as
  `Web search: DuckDuckGo returned a CAPTCHA challenge for "…" — returning partial results only.`
- **The model never sees that line.** `fetchSearchResults`
  (`src/tools/impl/webSearchTool.ts:572-577`) logs it as progress and returns
  an empty list, so the tool result is only `query: … / results: 0`. Every
  agent then reported that the "web_search backend returned zero results for
  every query".
- **It reproduces outside the app.** On 2026-12-08, one plain POST to
  `https://html.duckduckgo.com/html/` with Locopilot's headers returned
  HTTP 202 with DuckDuckGo's bot-check page (`#challenge-form`, detected by
  `isDdgCaptcha`, `webSearchTool.ts:240`) and no results.
- **It has been getting worse, not breaking all at once.** The first
  bot-check line in the database is in session 206. Recent sessions:

  | Session | Rows with a bot-check line | `web_search` results with hits |
  | ------- | -------------------------- | ------------------------------ |
  | 790     | 0                          | 1                              |
  | 800     | 2                          | 0                              |
  | 807     | 3                          | 0                              |
  | 813     | 2                          | 0                              |
  | 816     | 1                          | 0                              |
  | 820     | 0                          | 1                              |
  | 827     | 5                          | 0                              |
  | 829     | 1                          | 0 (both queries `results: 0`)  |
  | 830     | 2                          | 0                              |

  Sessions 790 and 820 are the last with real results.

## Likely causes (not confirmed which one sets off the block)

All three make Locopilot look like a bot:

1. **It scrapes DuckDuckGo's HTML search page.** That page has no API and is
   built to block automated clients, so this was always going to fail
   eventually.
2. **The user agent is not a browser:** `Locopilot/1.0 (+https://ollama.com)`
   (`src/tools/web/playwrightRenderer.ts:7`). The request also sends
   browser-style `Sec-Fetch-*` headers, which do not match that user agent.
3. **Searches have run in parallel since 2026-11-14** (`dcbd8ba`): up to 3 at
   once (`WEB_SEARCH_MAX_CONCURRENT_SEARCHES`), 300 ms apart
   (`WEB_SEARCH_QUERY_START_STAGGER_MS`). Sub-agents add load because each
   runs its own batch, and every query of a call is still sent after the
   first block, which probably keeps the IP flagged.

Comparing user agents to see which one gets past the bot check was
deliberately NOT tested: that is a way of evading the check.

## What needs to be done

### 1. Report the block honestly (small change, do it regardless)

- When the bot check appears, return a `search_error` such as
  "DuckDuckGo blocked this search with a bot check" instead of an empty
  result.
- After the first block, stop sending the remaining queries of that call, and
  ideally pause DuckDuckGo searches process-wide for a few minutes, so the
  app stops making the block worse.
- Update `tests/web-search-parallel.test.mjs` to match.

### 2. The real fix: move off DuckDuckGo scraping

- Make the search backend swappable (Strategy pattern, like the provider
  adapters): a `SearchBackend` with `search(query, limit)` returning
  `{ title, url, snippet }[]`, chosen in `config.json` under `webSearch`. The
  page fetching, page cache and compaction after the search stay as they are.
- Candidate backends:
  - **Self-hosted SearXNG** with JSON output enabled: free, no key, runs
    locally — fits the "Local, Private, Safe" philosophy.
  - **A search API with a key**, e.g. Brave Search: reliable, but queries go
    to an outside service, and the key needs storing like provider keys.
  - **Ollama's web search API**: NOT verified that it exists or what its
    terms are (see `CONFIRMATIONS.md` C-047).
- DuckDuckGo can stay as a last-resort fallback once the block is reported.

Not recommended: faking a browser user agent, or proxies, to get past the bot
check. It goes against DuckDuckGo's terms and they would change the check
again.

## Side issue: a query sent both joined and split

In session 830, one call's query 1/7 was all six queries joined with `;` into
one string, and each was then also sent separately — an extra wasted request.
Cause (traced): when the model passes `prompt` instead of `queries`,
`deriveQueriesFromPrompt` (`src/tools/impl/webSearchTool.ts:485`) always adds
the WHOLE prompt as the first query, then the pieces split on `;`, `,`, `and`…

## Quick wins for the current implementation (researched 2026-12-08)

Research notes: community reports describe DuckDuckGo's HTTP 202 as a soft
rate limit that clears on its own; the advice is to pace requests (about 1
per second or slower) and back off exponentially on each 202. There is no
official DuckDuckGo statement of the limits, so the thresholds are anecdotal.
Ollama does offer an official hosted search API (`POST
https://ollama.com/api/web_search`, Bearer key from a free Ollama account,
free tier), per docs.ollama.com — not yet called from here (C-047).

Ordered by value for effort:

1. **Lower `resultsPerQuery` from 15 to 10 or fewer (config only, no code).**
   The running `config.json` has `resultsPerQuery: 15`. The first DuckDuckGo
   page has about 10 results, so every query also sends a page-2 POST
   (`fetchSearchResults` pagination loop): this setting doubles the requests.
   `maxQueries: 10` on top lets one call send ~20 requests, per sub-agent.
   Lowering `maxQueries` to 3–5 helps too.
2. **Report the bot check as an error.** In `fetchSearchResults`, throw (or
   return a marker) on `isDdgCaptcha` so `runQuery` records a `search_error`
   ("DuckDuckGo blocked this search with a bot check; retry later or use
   fetch_url"). The model then knows search is blocked rather than empty, and
   stops retrying search after search.
3. **Circuit breaker: stop on the first block.** A module-level
   "blocked until" timestamp: on a bot check, set it to now + a few minutes
   (doubling on repeated blocks, reset on a success). While it is set, skip
   the remaining queries of the call and every later call (sub-agents
   included) with the same `search_error`, without contacting DuckDuckGo.
   This stops the app from re-provoking the block.
4. **DONE 2026-12-08 — run searches one at a time, paced.** Every DuckDuckGo
   request (first pages and pagination) now goes through one process-wide
   `duckDuckGoPacer` (`src/tools/web/requestPacer.ts`): one at a time, 1.5 s
   (`WEB_SEARCH_MIN_REQUEST_INTERVAL_MS`) from the end of one to the start of
   the next. It replaced the per-call 3-search cap and the 300 ms stagger.
   Page downloads stay parallel. Correction to the earlier note: sub-agents
   in one batch run one after another, not in parallel; the process-wide
   queue matters for separate conversations and tabs searching at once.
   Cost: a 10-query × 15-result call (20 requests) now takes ~30 s of
   searching before its last query starts, so items 1 and 5 matter more.
5. **Cache search results, not only pages.** A short-lived (e.g. 15 min)
   process-wide map of query → result list, next to the page cache. Sub-agents
   and retries often repeat the same query.
6. **Fix the joined-prompt query** (side issue above): do not add the whole
   prompt as a query when it splits into several pieces.
7. **Add the Ollama search API as the first backend.** Of the replacements this
   is the quickest: `config.json` already has an `ollama-home` provider on
   `ollama.com` with an API key, so no new credential is needed. It returns
   titles, URLs and snippets, which map onto `DuckDuckGoResult`; the page
   fetching and compaction after it stay as they are. Keep DuckDuckGo as the
   fallback behind the circuit breaker. Caveat: queries then go to Ollama's
   cloud — acceptable here only because the chat already runs on Ollama Cloud.

Not on the list on purpose: faking a browser user agent, TLS fingerprint
tricks, proxies, or switching DuckDuckGo endpoints to get round the block —
all are ways of evading the bot check.
