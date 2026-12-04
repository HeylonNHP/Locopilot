// PATCH /api/providers/[id] - set or clear ONE provider's own context window
//
// Body: { numCtx: <positive integer> | null }
//
// A provider's own `numCtx` outranks the global one, so the Settings "Context
// Size" field writes here when the provider in force has one. `null` removes it,
// so the global window applies again. Nothing else about the provider can be
// changed through this route, and the response never carries the API key
// (`hasApiKey` says whether one is stored).
//
// A config.json that exists but cannot be read is refused and left alone, as
// everywhere else (`readConfig`).
import { type NextRequest, NextResponse } from 'next/server';

import { readConfig, saveConfig } from '@/services/configManager';
import { setProviderNumCtx } from '@/services/providerNumCtx';
import { toPublicProvider } from '@/services/providerValidation';

export const dynamic = 'force-dynamic';

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  try {
    const { id } = await params;
    const saved = await readConfig();
    if (!saved.ok) {
      return NextResponse.json({ error: saved.message }, { status: 503 });
    }
    const config = saved.config;
    const result = setProviderNumCtx(config.providers ?? [], id, body);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    await saveConfig({ ...config, providers: result.providers });
    return NextResponse.json({ provider: toPublicProvider(result.provider) });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json(
      { error: `Failed to save the provider's context window: ${message}` },
      { status: 500 }
    );
  }
}
