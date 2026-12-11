import { fetchRequestedWindow } from '@/app/lib/numCtxClient';
import { patchProviderNumCtx } from '@/app/lib/providersClient';
import { describeError } from '@/util/error';

import type { SlashCommandContext, SlashCommandHandler } from './types';

/** Saves the window on the provider that owns one, then shows it. A failed save is reported. */
async function saveOnProvider(
  providerId: string,
  size: number,
  { addSystem, dispatch }: SlashCommandContext
): Promise<void> {
  try {
    const saved = await patchProviderNumCtx(providerId, size);
    if (!saved.ok) {
      addSystem(`Context size was not saved: ${saved.message}`);
      return;
    }
  } catch (err) {
    addSystem(`Context size was not saved: ${describeError(err)}`);
    return;
  }
  dispatch({ type: 'SET_PROVIDER_NUMCTX', providerId, numCtx: size });
  addSystem(`Context size set to ${size} for the current provider`);
}

/** Saves the global window setting, then shows it. */
async function saveGlobally(
  size: number,
  { addSystem, dispatch }: SlashCommandContext
): Promise<void> {
  try {
    const response = await fetch('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ numCtx: size }),
    });
    if (!response.ok) {
      addSystem(`Context size was not saved (HTTP ${response.status}).`);
      return;
    }
  } catch (err) {
    addSystem(`Context size was not saved: ${describeError(err)}`);
    return;
  }
  dispatch({ type: 'SET_CONFIG', config: { requestedNumCtx: size } });
  addSystem(`Context size set to ${size}`);
}

/**
 * `/ctx <size>`: saves the context window IN FORCE — on the active provider
 * when it has a window of its own, else the global setting.
 */
export const ctxCommand: SlashCommandHandler = async (args, ctx) => {
  const size = Number.parseInt(args, 10);
  if (!args || Number.isNaN(size) || size <= 0) {
    ctx.addSystem('Usage: /ctx <size> (e.g., /ctx 8192)');
    return;
  }
  // Save FIRST, then update the page: changing `requestedNumCtx` makes
  // the page ask the server for the window again, and that answer must
  // read the setting that was just saved, not the old one.
  //
  // A provider with a window of its own outranks the global one, so
  // for such a provider the number is saved ON the provider: saving
  // the global window would report success and change nothing.
  const providerId = ctx.refs.activeProviderIdRef.current;
  const inForce = await fetchRequestedWindow(ctx.refs.modelRef.current, providerId);
  if (inForce?.requestedFrom === 'provider' && providerId) {
    await saveOnProvider(providerId, size, ctx);
    return;
  }
  await saveGlobally(size, ctx);
};
