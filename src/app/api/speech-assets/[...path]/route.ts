import { type NextRequest, NextResponse } from 'next/server';
// GET /api/speech-assets/<path>
//
// Serves the files `npm run speech:setup` puts under `models/speech/`: the
// Whisper model, the ONNX Runtime and voice-activity files and the two browser
// bundles. A route rather than `public/`, so files downloaded after a build are
// served too. Read-only, and nothing outside that folder can be reached.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

export const dynamic = 'force-dynamic';

const CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.onnx': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
};

const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 });

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
): Promise<Response> {
  const root = path.join(/* turbopackIgnore: true */ process.cwd(), 'models', 'speech');
  const { path: segments } = await params;
  const file = path.join(/* turbopackIgnore: true */ root, ...segments);
  const type = CONTENT_TYPES[path.extname(file)];
  if (!type || !file.startsWith(root + path.sep)) return notFound();
  try {
    const info = await stat(file);
    if (!info.isFile()) return notFound();
    const body = Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>;
    return new Response(body, {
      headers: {
        'Content-Type': type,
        'Content-Length': String(info.size),
        'Cache-Control': 'no-cache',
      },
    });
  } catch {
    return notFound();
  }
}
