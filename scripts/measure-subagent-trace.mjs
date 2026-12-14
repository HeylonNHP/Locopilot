/**
 * Measures how long a sub-agent trace takes to draw (docs/SUBAGENT_BUBBLES_PLAN.md,
 * Phase 4, item 4): the REAL `SubagentTraceBubble`, bundled with esbuild and
 * drawn by React in headless Chromium, with the app's own compiled styles.
 *
 *   node scripts/measure-subagent-trace.mjs [--steps 500] [--updates 200]
 *
 * For each case it reports the main-thread time of one streamed update: the
 * React render plus the layout the browser has to do before it can paint
 * (read synchronously, as the trace's own scroll code does). Paint itself is
 * not included. Cases:
 *   - open, live: the trace is open and a reply streams into its last turn;
 *   - collapsed: the trace is closed while it streams;
 *   - and the time to first draw a saved trace, folded (with a final report)
 *     and unfolded (without one).
 * Both React builds are measured: development (what `npm run dev` serves)
 * and production.
 *
 * It then CHECKS the scrolling (not a timing): the box is at its end after
 * the first draw and while text streams; it stays put while the user reads
 * higher up; it follows again once they return to the end; and when the
 * agent finishes, the start of a long final report is at the top of the box.
 * A failed check sets a non-zero exit code.
 *
 * Playwright's own Chromium is used; if that is not installed, set
 * LOCOPILOT_CHROMIUM_PATH to a Chrome or Chromium executable.
 */

import esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import * as sass from 'sass';

import { repoRoot, serveStatic } from '../tests/helpers/browserHarness.mjs';

function argument(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : Number(process.argv[index + 1]);
}

const STEPS = argument('steps', 500);
const UPDATES = argument('updates', 200);
const outDir = path.join(repoRoot, 'scripts', 'trace-bench', 'dist');

const STYLES = [
  'src/app/globals.scss',
  'src/components/ChatMessageBubble/ChatMessageBubble.scss',
  'src/components/ChatMessageBubble/SubagentTraceBubble/SubagentTraceBubble.scss',
  'src/components/ChatMessageBubble/SubagentStepList/SubagentStepList.scss',
  'src/components/ChatMessageBubble/ReasoningBlock/ReasoningBlock.scss',
  'src/components/ChatMessageBubble/CopyMarkdownButton/CopyMarkdownButton.scss',
  'src/components/MarkdownMessage/MarkdownMessage.scss',
];

function compileStyles() {
  return STYLES.map(
    (file) =>
      sass.compile(path.join(repoRoot, file), {
        loadPaths: [path.join(repoRoot, 'src/app/styles')],
        quietDeps: true,
        silenceDeprecations: ['import', 'global-builtin', 'color-functions'],
      }).css
  ).join('\n');
}

// `next/dynamic` outside Next: React.lazy, which is what it does on the client.
const DYNAMIC_SHIM = `
import React, { Suspense, lazy } from 'react';
export default function dynamic(loader) {
  const Lazy = lazy(async () => {
    const mod = await loader();
    return { default: mod.default ?? mod };
  });
  return function Dynamic(props) {
    return React.createElement(Suspense, { fallback: null }, React.createElement(Lazy, props));
  };
}
`;

const ENTRY = `
import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

import { SubagentTraceBubble } from '@/components/ChatMessageBubble/SubagentTraceBubble';
import { applySubagentStepEvent } from '@/services/subagentSteps';

const filler = (words) => Array.from({ length: words }, (_, i) => 'word' + (i % 17)).join(' ');
const REPLY = '### Findings\\n\\n- ' + filler(30) + '\\n- ' + filler(30) + '\\n\\n\\\`\\\`\\\`ts\\nconst x = 1;\\n\\\`\\\`\\\`\\n\\n' + filler(40);

// Five steps a turn: reasoning, reply text, a tool card with its result, a notice.
function buildSteps(count) {
  let steps = [];
  const turns = Math.ceil(count / 5);
  for (let turn = 1; turn <= turns; turn += 1) {
    steps = applySubagentStepEvent(steps, { kind: 'chunk', type: 'thinking', turn, text: filler(80) });
    steps = applySubagentStepEvent(steps, { kind: 'chunk', type: 'content', turn, text: REPLY });
    const callId = turn + '.0';
    steps = applySubagentStepEvent(steps, { kind: 'toolStart', turn, callId, name: 'web_search', arguments: JSON.stringify({ queries: [filler(6), filler(6)] }) });
    steps = applySubagentStepEvent(steps, { kind: 'line', turn, text: 'searching…', callId });
    steps = applySubagentStepEvent(steps, { kind: 'toolResult', callId, result: { text: filler(600), isError: false } });
    steps = applySubagentStepEvent(steps, { kind: 'line', turn, text: '[tool] web_search finished', tone: 'info' });
  }
  return { steps: steps.slice(0, count), turns };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return { median: at(0.5), p95: at(0.95), max: sorted.at(-1) };
}

async function mount(container, props) {
  const root = createRoot(container);
  const start = performance.now();
  flushSync(() => root.render(React.createElement(SubagentTraceBubble, props)));
  void container.scrollHeight;
  const firstDraw = performance.now() - start;
  // Let the markdown component load and draw, as it would in the app.
  await sleep(300);
  return { root, firstDraw };
}

window.bench = async ({ steps: count, updates, scenario }) => {
  const container = document.getElementById('root');
  container.innerHTML = '';
  const { steps: initial, turns } = buildSteps(count);
  const live = scenario.startsWith('live');
  const props = { agentId: 'agent-1', steps: initial, live, finalTurn: scenario === 'saved-folded' ? turns : undefined };
  const { root, firstDraw } = await mount(container, props);
  const box = container.querySelector('.bubble-subagent-scroll');
  const drawnSteps = container.querySelectorAll('.subagent-steps > *').length;

  if (scenario === 'live-collapsed') {
    flushSync(() => container.querySelector('.bubble-subagent-toggle').click());
  }

  const samples = [];
  if (live) {
    let steps = initial;
    const turn = turns + 1;
    for (let i = 0; i < updates; i += 1) {
      steps = applySubagentStepEvent(steps, { kind: 'chunk', type: 'content', turn, text: ' piece' + i });
      const start = performance.now();
      flushSync(() => root.render(React.createElement(SubagentTraceBubble, { ...props, steps })));
      void container.scrollHeight;
      void (box ? box.scrollTop : 0);
      samples.push(performance.now() - start);
      // One update per frame, roughly as the page's text window delivers them.
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    }
  }
  root.unmount();
  return { firstDraw, drawnTurns: drawnSteps, update: samples.length ? stats(samples) : null };
};

// Waits until the trace stops changing size (the markdown is drawn late and
// at a time that varies), so a check never lands between a change and the
// box catching up with it, which a person would not see.
const settle = async (box) => {
  let last = -1;
  let still = 0;
  while (still < 5) {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    still = box.scrollHeight === last ? still + 1 : 0;
    last = box.scrollHeight;
  }
};

const frames = async (n) => {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => requestAnimationFrame(() => resolve()));
};

// Where the box ends up scrolled, with turns out of view drawn as placeholders.
window.checkScroll = async ({ steps: count }) => {
  const container = document.getElementById('root');
  container.innerHTML = '';
  const { steps: initial, turns } = buildSteps(count);
  const props = { agentId: 'agent-1', steps: initial, live: true, finalTurn: undefined };
  const { root } = await mount(container, props);
  const box = container.querySelector('.bubble-subagent-scroll');
  const gap = () => box.scrollHeight - box.clientHeight - box.scrollTop;
  const results = {};
  await settle(box);
  results.atBottomAfterMount = gap();

  let steps = initial;
  const turn = turns + 1;
  const push = async (n, prefix) => {
    for (let i = 0; i < n; i += 1) {
      steps = applySubagentStepEvent(steps, { kind: 'chunk', type: 'content', turn, text: ' ' + prefix + i + (i % 10 === 0 ? '\\n\\n' : '') });
      flushSync(() => root.render(React.createElement(SubagentTraceBubble, { ...props, steps })));
      await frames(1);
    }
    await settle(box);
  };
  await push(40, 'a');
  results.atBottomAfterUpdates = gap();

  // The user scrolls up to read (a wheel first, as a person's scroll has): the box must stay there.
  box.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
  box.scrollTop = Math.floor(box.scrollHeight / 3);
  await settle(box);
  const readingAt = box.scrollTop;
  await push(40, 'b');
  results.movedWhileReading = box.scrollTop - readingAt;

  // Back to the bottom: following resumes.
  box.scrollTop = box.scrollHeight;
  await settle(box);
  await push(40, 'c');
  results.atBottomAfterReturning = gap();

  // A long report, taller than the box, so its start must be scrolled to.
  steps = applySubagentStepEvent(steps, { kind: 'chunk', type: 'content', turn, text: ' ' + filler(3000) });
  flushSync(() => root.render(React.createElement(SubagentTraceBubble, { ...props, steps })));
  await settle(box);

  // The agent finishes: the box shows the report's start.
  flushSync(() => root.render(React.createElement(SubagentTraceBubble, { ...props, steps, finalTurn: turn })));
  await settle(box);
  const report = container.querySelector('.subagent-steps-final');
  results.reportTopFromBoxTop = report.getBoundingClientRect().top - box.getBoundingClientRect().top;
  root.unmount();
  return results;
};
`;

async function build(mode) {
  const dir = path.join(outDir, mode);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'dynamic-shim.mjs'), DYNAMIC_SHIM, 'utf8');
  await fs.writeFile(path.join(dir, 'harness.entry.tsx'), ENTRY, 'utf8');
  await fs.writeFile(
    path.join(dir, 'index.html'),
    `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><style>${compileStyles()}</style></head>` +
      `<body><div id="root" style="width:900px"></div><script type="module" src="harness.mjs"></script></body></html>`,
    'utf8'
  );
  await esbuild.build({
    entryPoints: [path.join(dir, 'harness.entry.tsx')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    outfile: path.join(dir, 'harness.mjs'),
    absWorkingDir: repoRoot,
    jsx: 'automatic',
    loader: { '.scss': 'empty', '.css': 'empty' },
    alias: { 'next/dynamic': path.join(dir, 'dynamic-shim.mjs') },
    define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
    minify: mode === 'production',
    logLevel: 'error',
  });
  return dir;
}

const CASES = [
  ['live-open', 'open, live'],
  ['live-collapsed', 'collapsed, live'],
  ['saved-folded', 'saved, folded (final report)'],
  ['saved-unfolded', 'saved, unfolded (no report)'],
];

const fmt = (n) => `${n.toFixed(2)} ms`;

const browser = await chromium.launch({
  headless: true,
  ...(process.env.LOCOPILOT_CHROMIUM_PATH
    ? { executablePath: process.env.LOCOPILOT_CHROMIUM_PATH }
    : {}),
});
try {
  for (const mode of ['development', 'production']) {
    const dir = await build(mode);
    const { server, port } = await serveStatic(dir);
    try {
      console.log(`\nReact ${mode} build, ${STEPS} steps, ${UPDATES} updates per case`);
      for (const [scenario, label] of CASES) {
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        page.on('pageerror', (error) => console.error('page error:', error.message));
        await page.goto(`http://127.0.0.1:${port}/`);
        await page.waitForFunction(() => typeof globalThis.bench === 'function');
        // A warm-up run, then the measured one.
        await page.evaluate((args) => globalThis.bench(args), {
          steps: STEPS,
          updates: 20,
          scenario,
        });
        const result = await page.evaluate((args) => globalThis.bench(args), {
          steps: STEPS,
          updates: UPDATES,
          scenario,
        });
        const update = result.update
          ? `update median ${fmt(result.update.median)}, p95 ${fmt(result.update.p95)}, max ${fmt(result.update.max)}`
          : 'no updates';
        console.log(`  ${label}: first draw ${fmt(result.firstDraw)}; ${update}`);
        await page.close();
      }
      // Scroll checks (not timings): where the box is after each step of a session.
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.on('pageerror', (error) => console.error('page error:', error.message));
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.waitForFunction(() => typeof globalThis.checkScroll === 'function');
      const scroll = await page.evaluate((args) => globalThis.checkScroll(args), { steps: STEPS });
      await page.close();
      const checks = [
        ['at the bottom after the first draw', scroll.atBottomAfterMount <= 24],
        ['still at the bottom after 40 updates', scroll.atBottomAfterUpdates <= 24],
        ['not moved while the user reads higher up', Math.abs(scroll.movedWhileReading) <= 1],
        ['following again after returning to the bottom', scroll.atBottomAfterReturning <= 24],
        [
          'the final report starts at the top of the box',
          Math.abs(scroll.reportTopFromBoxTop - 8) <= 4,
        ],
      ];
      console.log(`  scroll: ${JSON.stringify(scroll)}`);
      for (const [label, ok] of checks) {
        console.log(`    ${ok ? 'ok  ' : 'FAIL'} ${label}`);
        if (!ok) process.exitCode = 1;
      }
    } finally {
      server.close();
    }
  }
} finally {
  await browser.close();
}
