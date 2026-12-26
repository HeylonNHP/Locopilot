#!/usr/bin/env node
/**
 * Sets up the in-browser Whisper dictation engine under `models/speech/`:
 * downloads the pinned model (about 0.56 GB, once), copies the ONNX Runtime and
 * voice-activity files, and bundles the two browser modules. The app serves
 * that folder itself, so nothing is fetched from the internet at run time.
 *
 * Usage:  npm run speech:setup
 */

import * as esbuild from 'esbuild';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'models', 'speech');
const RUNTIME = path.join(OUT, 'runtime');

const REPO = 'onnx-community/whisper-large-v3-turbo';
const REVISION = '360ebcde2559d60bb474678be3c1de9ef347d01a';
/** Weights are checked by hash; the small files are fixed by the revision. */
const WEIGHTS = {
  'onnx/encoder_model_q4f16.onnx':
    'aafd3383f1aa372db0825a885730ebbbae7e34871ec0460428663c69641a63d0',
  'onnx/decoder_model_merged_q4f16.onnx':
    '45981cdd958a4c8e1447839850d2e6e27e30974ccbe31b4a1e5ebe9ad8965a5f',
};
const CONFIG_FILES = [
  'added_tokens.json',
  'config.json',
  'generation_config.json',
  'merges.txt',
  'normalizer.json',
  'preprocessor_config.json',
  'quantize_config.json',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'vocab.json',
];

async function sha256(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

async function download(name, expected) {
  const target = path.join(OUT, REPO, name);
  if (existsSync(target)) {
    const actual = expected ? await sha256(target) : expected;
    if (actual === expected) return;
  }
  console.log(`Downloading ${name}…`);
  await mkdir(path.dirname(target), { recursive: true });
  const response = await fetch(`https://huggingface.co/${REPO}/resolve/${REVISION}/${name}`);
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  const partial = `${target}.part`;
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
  if (expected && (await sha256(partial)) !== expected) {
    await rm(partial);
    throw new Error(`${name}: the downloaded file does not match its expected hash`);
  }
  await rename(partial, target);
}

/** The `dist` folder of a package, as resolved from `from`. */
function distOf(name, from = path.join(ROOT, 'package.json')) {
  const require = createRequire(from);
  let dir = path.dirname(require.resolve(name));
  while (path.basename(dir) !== 'dist') dir = path.dirname(dir);
  return dir;
}

async function copyMatching(from, to, pattern) {
  await mkdir(to, { recursive: true });
  const all = await readdir(from);
  const names = all.filter((name) => pattern.test(name));
  if (names.length === 0) throw new Error(`No files to copy from ${from}`);
  await Promise.all(names.map((name) => copyFile(path.join(from, name), path.join(to, name))));
}

const bundle = (entry, out) =>
  esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    outfile: path.join(RUNTIME, out),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    minify: true,
    logLevel: 'warning',
  });

// Written last, so the app only sees a complete set-up.
const manifest = path.join(RUNTIME, 'setup.json');
await rm(manifest, { force: true });

for (const name of CONFIG_FILES) await download(name);
for (const [name, hash] of Object.entries(WEIGHTS)) await download(name, hash);

const rootRequire = createRequire(path.join(ROOT, 'package.json'));
const transformers = rootRequire.resolve('@huggingface/transformers');
const vadDist = distOf('@ricky0123/vad-web');
const ortFiles = /^ort-wasm.*\.(mjs|wasm)$/;
await copyMatching(distOf('onnxruntime-web', transformers), path.join(RUNTIME, 'ort'), ortFiles);
await copyMatching(
  distOf('onnxruntime-web', path.join(vadDist, 'index.js')),
  path.join(RUNTIME, 'vad-ort'),
  ortFiles
);
await copyMatching(
  vadDist,
  path.join(RUNTIME, 'vad'),
  /^(silero_vad_v5\.onnx|vad\.worklet\.bundle\.min\.js)$/
);
await bundle('src/services/dictation/whisper/whisperWorker.ts', 'worker.js');
await bundle('src/services/dictation/whisper/vadBundle.ts', 'vad.js');

await writeFile(manifest, JSON.stringify({ model: REPO, revision: REVISION }, null, 2));
console.log('Speech engine ready. Choose it in Settings > Dictation.');
