#!/usr/bin/env node
/**
 * Plain-text effectiveness report for context pruning, from `context_events`.
 *
 * Usage: node scripts/context-pruning-report.mjs [path/to/locopilot.db]
 *
 * The default is ./locopilot.db (the app's `DB_PATH` is relative to the folder
 * it runs in). The database is opened read-only.
 */

import Database from 'better-sqlite3';
import path from 'node:path';

const dbPath = path.resolve(process.argv[2] ?? 'locopilot.db');

let db;
try {
  db = new Database(dbPath, { readonly: true, fileMustExist: true });
} catch (err) {
  console.error(`Cannot open ${dbPath}: ${err.message}`);
  process.exit(1);
}

const hasTable = db
  .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'context_events'")
  .get();
if (!hasTable) {
  console.log(`No context_events table in ${dbPath}: nothing has been recorded yet.`);
  process.exit(0);
}

const rows = db
  .prepare(
    'SELECT id, session_id, request_id, agent_id, event, source, tokens_before, tokens_after, item_count, detail FROM context_events ORDER BY id'
  )
  .all()
  .map((row) => {
    let detail = {};
    try {
      detail = JSON.parse(row.detail ?? '{}') ?? {};
    } catch {
      // A damaged detail costs that row's detail only.
    }
    return { ...row, detail };
  });
db.close();

const sum = (list, value) => list.reduce((total, item) => total + (Number(value(item)) || 0), 0);
const num = (value) => Math.round(value).toLocaleString('en-US');
const pct = (part, whole) => (whole > 0 ? `${((100 * part) / whole).toFixed(1)}%` : 'n/a');
const share = (part, whole) => `${num(part)} of ${num(whole)} (${pct(part, whole)})`;
const average = (total, count) => (count > 0 ? (total / count).toFixed(2) : 'n/a');
const of = (...names) => rows.filter((row) => names.includes(row.event));
const freed = (list) =>
  sum(list, (row) => (row.tokens_before ?? 0) - (row.tokens_after ?? row.tokens_before ?? 0));

const out = [`Context pruning report: ${dbPath}`, `Events: ${num(rows.length)}`, ''];

out.push('Events by type and source');
const counts = new Map();
for (const row of rows) {
  const key = `${row.event} (${row.source ?? 'no source'})`;
  counts.set(key, (counts.get(key) ?? 0) + 1);
}
for (const [key, count] of [...counts].sort()) out.push(`  ${key}: ${num(count)}`);

const prunes = of('prune');
const stubs = of('auto_stub');
out.push(
  '',
  'Tokens freed (estimated)',
  `  by model prunes: ${num(freed(prunes))} in ${num(prunes.length)} prunes, ${num(sum(prunes, (r) => r.item_count))} items`,
  `  by automatic stubs: ${num(freed(stubs))} in ${num(stubs.length)} passes, ${num(sum(stubs, (r) => r.item_count))} items`
);
for (const part of ['result', 'arguments', 'text', 'thinking']) {
  out.push(`  ${part} items removed: ${num(sum([...prunes, ...stubs], (r) => r.detail[part]))}`);
}

// One turn_end per chat turn that ran tools. A turn "used the tool" when it
// pruned, or has a list/prune/restore/refused event of the same request.
const turns = of('turn_end');
// A sub-agent shares its parent's request id, so only the main chat's events count.
const toolRequests = new Set(
  of('list', 'prune', 'restore', 'refused')
    .filter((row) => row.agent_id === null)
    .map((row) => row.request_id)
    .filter(Boolean)
);
const usedTool = (turn) =>
  Number(turn.detail.modelPrunes) > 0 || toolRequests.has(turn.request_id);
const offered = turns.filter((turn) => turn.detail.toolOffered !== false);
const sessions = new Map();
for (const turn of turns) {
  if (turn.session_id === null) continue;
  const list = sessions.get(turn.session_id);
  if (list) list.push(turn);
  else sessions.set(turn.session_id, [turn]);
}
const sessionLists = [...sessions.values()];
out.push(
  '',
  'Use of the tool by the model (turns that ran tools)',
  `  turns offered the tool: ${share(offered.filter(usedTool).length, offered.length)}`,
  `  sessions offered the tool: ${share(
    sessionLists.filter((list) => list.some(usedTool)).length,
    sessionLists.filter((list) => list.some((t) => t.detail.toolOffered !== false)).length
  )}`,
  `  tokens saved, as reported at turn end: ${num(sum(turns, (t) => t.detail.savedTokens))}`
);

const prunedItems = sum([...prunes, ...stubs], (r) => r.item_count);
const restored = sum(of('restore'), (r) => r.item_count);
const refetches = of('refetch');
const byTool = new Map();
for (const row of refetches) {
  const tool = row.detail.tool ?? 'unknown';
  byTool.set(tool, (byTool.get(tool) ?? 0) + 1);
}
out.push(
  '',
  'Regret signals (as a share of pruned items)',
  `  restored: ${share(restored, prunedItems)}`,
  `  fetched again: ${share(refetches.length, prunedItems)}`
);
// Separately, so the model's choices and the safety net are judged apart.
for (const [source, label, removals] of [
  ['model', 'removed by the model', prunes],
  ['auto', 'stubbed automatically', stubs],
]) {
  const again = refetches.filter((row) => row.source === source).length;
  out.push(`  fetched again, ${label}: ${share(again, sum(removals, (r) => r.item_count))}`);
}
for (const [tool, count] of [...byTool].sort((a, b) => b[1] - a[1])) {
  out.push(`    ${tool}: ${num(count)}`);
}

const pruned = (turn) =>
  (Number(turn.detail.modelPrunes) || 0) + (Number(turn.detail.autoStubs) || 0) > 0;
const compactionsOf = (list) => sum(list, (t) => t.detail.compactions);
const toolCallsOf = (list) => sum(list, (t) => t.detail.toolCalls);
const describeTurns = (list) =>
  `${num(list.length)}, ${num(compactionsOf(list))} compactions (${average(compactionsOf(list), list.length)} each, ${average(100 * compactionsOf(list), toolCallsOf(list))} per 100 tool calls)`;
const describeSessions = (list) => {
  const total = sum(list, compactionsOf);
  return `${num(list.length)}, ${num(total)} compactions (${average(total, list.length)} each)`;
};
out.push(
  '',
  'Compactions with and without pruning',
  `  turns with pruning: ${describeTurns(turns.filter(pruned))}`,
  `  turns without: ${describeTurns(turns.filter((t) => !pruned(t)))}`,
  `  sessions with pruning: ${describeSessions(sessionLists.filter((l) => l.some(pruned)))}`,
  `  sessions without: ${describeSessions(sessionLists.filter((l) => !l.some(pruned)))}`,
  '  Not a controlled comparison: long turns are both more likely to prune and to compact.'
);
const compactions = of('compaction');
out.push(
  `  compaction events: ${num(compactions.length)}, ${num(freed(compactions))} tokens removed`,
  '',
  `Refused calls: ${num(of('refused').length)}`,
  `Automatic stubs skipped: ${num(of('auto_stub_skipped').length)}`
);

console.log(out.join('\n'));
