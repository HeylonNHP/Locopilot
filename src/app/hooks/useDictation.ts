'use client';

/**
 * React binding for the swappable dictation provider framework.
 *
 * The hook owns one provider instance (created lazily on the first user
 * gesture, never during SSR) and exposes only `status`, `interimText`,
 * `error` and `toggle`/`abort`. Interim text stays in hook-local state rather
 * than `chatStore`, so a 10-words-per-second preview never re-renders the
 * whole app. Final text is handed to `onFinal`, which inserts it at the caret.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { DictationProvider, DictationProviderId, DictationStatus } from '@/types/dictation';

import { createDictationProvider } from '@/services/dictation/registry';

export interface UseDictationOptions {
  /** Configured provider id; `'none'` disables the button. */
  providerId: DictationProviderId;
  /** BCP 47 language tag. */
  language: string;
  /** Called with each final committed chunk; insert at the caret, never auto-send. */
  onFinal: (text: string) => void;
}

export interface UseDictationResult {
  status: DictationStatus;
  interimText: string;
  error: string | null;
  /** Start/stop dictation; prepares (and possibly installs) the model first. */
  toggle: () => void;
  /** Cancel an active recording and discard interim text. */
  abort: () => void;
}

export function useDictation({
  providerId,
  language,
  onFinal,
}: UseDictationOptions): UseDictationResult {
  const [status, setStatus] = useState<DictationStatus>('ready');
  const [interimText, setInterimText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const providerRef = useRef<DictationProvider | null>(null);
  const busyRef = useRef(false);
  const onFinalRef = useRef(onFinal);
  onFinalRef.current = onFinal;

  const getProvider = useCallback((): DictationProvider => {
    if (!providerRef.current) {
      providerRef.current = createDictationProvider(providerId, {
        onInterim: (text) => setInterimText(text),
        onFinal: (text) => onFinalRef.current(text),
        onStatus: (info) => {
          setStatus(info.status);
          setError(
            info.status === 'error' || info.status === 'unsupported' ? (info.message ?? null) : null
          );
        },
      });
    }
    return providerRef.current;
  }, [providerId]);

  // Release the mic and drop the provider when the composer unmounts
  // (e.g. when a turn starts and InputArea unmounts ChatInput) or when the
  // configured provider changes.
  useEffect(
    () => () => {
      providerRef.current?.dispose();
      providerRef.current = null;
    },
    [providerId]
  );

  const toggle = useCallback(() => {
    if (busyRef.current) return;
    const provider = getProvider();
    if (status === 'listening' || status === 'processing') {
      provider.stop();
      setStatus('ready');
      return;
    }
    busyRef.current = true;
    setError(null);
    setInterimText('');
    void provider
      .prepare(language)
      .then((ok) => {
        if (!ok) return;
        provider.start(language);
      })
      .catch(() => {
        setStatus('error');
        setError('Dictation could not start.');
      })
      .finally(() => {
        busyRef.current = false;
      });
  }, [getProvider, language, status]);

  const abort = useCallback(() => {
    providerRef.current?.abort();
    setInterimText('');
    setStatus('ready');
  }, []);

  return { status, interimText, error, toggle, abort };
}
