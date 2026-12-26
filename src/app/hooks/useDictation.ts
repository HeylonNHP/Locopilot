'use client';

/**
 * React binding for the swappable dictation provider framework.
 *
 * The hook owns one provider instance (created lazily on the first user
 * gesture, never during SSR) and exposes `status`, `interimText`,
 * `message`, `isPreparing` and `toggle`/`abort`. Interim text stays in hook-local state rather
 * than `chatStore`, so a 10-words-per-second preview never re-renders the
 * whole app. Final text is handed to `onFinal`, which inserts it at the caret.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  DictationProvider,
  DictationProviderId,
  DictationSettings,
  DictationStatus,
} from '@/types/dictation';

import { createDictationProvider } from '@/services/dictation/registry';

export interface UseDictationOptions {
  /** Configured provider id; `'none'` disables the button. */
  providerId: DictationProviderId;
  /** False releases the microphone and clears anything on screen. */
  enabled: boolean;
  /** BCP 47 language tag. */
  language: string;
  /** Vocabulary and unload time, read by the engine while it runs. */
  settings: DictationSettings;
  /** Called with each final committed chunk; insert at the caret, never auto-send. */
  onFinal: (text: string) => void;
}

export interface UseDictationResult {
  status: DictationStatus;
  interimText: string;
  /** The provider's explanation of an error, a download or a start in progress. */
  message: string | null;
  /** Start/stop dictation; prepares (and possibly installs) the model first. */
  toggle: () => void;
  /** Cancel a recording, a start or a pending download-then-start. */
  abort: () => void;
  /** True while capability is being checked, which may not show in `status` yet. */
  isPreparing: () => boolean;
  /**
   * For engines whose text comes after recording: stops the recording if need
   * be and returns true while text is still to come, so a send can wait.
   */
  holdSend: () => boolean;
}

export function useDictation({
  providerId,
  enabled,
  language,
  settings,
  onFinal,
}: UseDictationOptions): UseDictationResult {
  const [status, setStatus] = useState<DictationStatus>('ready');
  const [interimText, setInterimText] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const providerRef = useRef<DictationProvider | null>(null);
  /** The provider whose `prepare()` is still running, if any. */
  const preparingRef = useRef<DictationProvider | null>(null);
  const onFinalRef = useRef(onFinal);
  onFinalRef.current = onFinal;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const getProvider = useCallback((): DictationProvider => {
    if (providerRef.current) return providerRef.current;
    // A released provider may still report (a download finishing); ignore it.
    const isCurrent = () => providerRef.current === provider;
    const provider: DictationProvider = createDictationProvider(
      providerId,
      {
        onInterim: (text) => {
          if (isCurrent()) setInterimText(text);
        },
        onFinal: (text) => {
          if (isCurrent()) onFinalRef.current(text);
        },
        onStatus: (info) => {
          if (!isCurrent()) return;
          setStatus(info.status);
          setMessage(info.message ?? null);
        },
      },
      () => settingsRef.current
    );
    providerRef.current = provider;
    return provider;
  }, [providerId]);

  /** Release the mic, drop the provider and reset what is shown. */
  const abort = useCallback(() => {
    providerRef.current?.dispose();
    providerRef.current = null;
    preparingRef.current = null;
    setStatus('ready');
    setInterimText('');
    setMessage(null);
  }, []);

  // Runs when the composer unmounts (a turn starting), when dictation is turned
  // off and when the engine changes.
  useEffect(() => abort, [providerId, enabled, abort]);

  const toggle = useCallback(() => {
    const provider = getProvider();
    if (preparingRef.current === provider) return;
    if (status === 'listening' || status === 'processing') {
      // Before `stop()`, which may report that it is still transcribing.
      setStatus('ready');
      setMessage(null);
      provider.stop();
      return;
    }
    preparingRef.current = provider;
    setMessage(null);
    setInterimText('');
    void provider
      .prepare(language)
      .then((ok) => {
        if (ok && providerRef.current === provider) provider.start(language);
      })
      .catch(() => {
        if (providerRef.current !== provider) return;
        setStatus('error');
        setMessage('Dictation could not start.');
      })
      .finally(() => {
        if (preparingRef.current === provider) preparingRef.current = null;
      });
  }, [getProvider, language, status]);

  const isPreparing = useCallback(() => preparingRef.current !== null, []);

  const holdSend = useCallback(() => {
    if (!providerRef.current?.finalisesAfterStop) return false;
    if (status === 'listening') {
      toggle();
      return true;
    }
    return status === 'transcribing';
  }, [status, toggle]);

  return { status, interimText, message, toggle, abort, isPreparing, holdSend };
}
