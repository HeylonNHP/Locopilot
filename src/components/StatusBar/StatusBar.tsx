'use client';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useChat } from '@/app/lib/chatStore';
import { describeContextWindow } from '@/app/lib/contextWindow';
import { resolveTpsDisplay } from '@/app/lib/tpsDisplay';
import CompletionModeSelector from '@/components/CompletionModeSelector';
import ContextUsagePopover from '@/components/ContextUsagePopover';
import ModelSelector from '@/components/ModelSelector';
import ReasoningEffortSelector from '@/components/ReasoningEffortSelector';
import { displayedEffort } from '@/services/reasoningLevels';
import { compactionSelectionToPair } from '@/services/sessionSelection';
import { REASONING_EFFORT_LABELS } from '@/types/chatConfig';

import './StatusBar.scss';

export default function StatusBar() {
  const { state } = useChat();
  const {
    tokenStats,
    model,
    compaction,
    defaultCompactionModel,
    messages,
    effectiveNumCtx,
    modelMaxNumCtx,
    currentTps,
    completionMode,
    maxPromptLoopIterations,
    currentSessionId,
    streamingSessions,
    models,
    modelsLoading,
    reasoningEffort,
    defaultReasoningEffort,
    providers,
    activeProviderId,
    modelSwitchPendingSessions,
  } = state;
  // The compaction model the conversation actually uses: its own, or the
  // global one it inherits. The server resolves the same way.
  //
  // The conversation's own selection is ONE value; its loose projection is
  // the model name (`null` when it inherits the default, `''` when it
  // compacts with its own main model).
  const effectiveCompactionModel =
    compactionSelectionToPair(compaction).model ?? defaultCompactionModel;

  // Whether the conversation on screen is the one with a model switch still
  // waiting to be applied — another conversation's pending switch is not
  // shown here.
  const modelSwitchPending =
    currentSessionId !== null && modelSwitchPendingSessions.has(currentSessionId);
  const [showSelector, setShowSelector] = useState(false);
  const [showCompactionSelector, setShowCompactionSelector] = useState(false);
  const [isDark, setIsDark] = useState(false);
  const modelRef = useRef<HTMLSpanElement>(null);
  const compactionRef = useRef<HTMLSpanElement>(null);
  const modeRef = useRef<HTMLSpanElement>(null);
  const reasoningRef = useRef<HTMLSpanElement>(null);
  const lastClickRef = useRef<{ x: number; y: number } | null>(null);
  const [showModeSelector, setShowModeSelector] = useState(false);
  const [showReasoningSelector, setShowReasoningSelector] = useState(false);
  const [showContextPopover, setShowContextPopover] = useState(false);
  const contextUsageRef = useRef<HTMLButtonElement>(null);

  // Sync isDark with the current data-theme attribute (set by FOUC script or toggle)
  useEffect(() => {
    const { dataset } = document.documentElement;
    setIsDark(dataset.theme === 'dark');
  }, []);

  useEffect(() => {
    if (modelsLoading) {
      setShowSelector(false);
      setShowCompactionSelector(false);
    }
  }, [modelsLoading]);

  const handleOpenSelector = useCallback(
    ({ clientX, clientY }: { clientX: number; clientY: number }) => {
      if (!modelsLoading && models.length > 0 && model) {
        // Snapshot the click coordinates so the dropdown can anchor to the
        // exact point the user clicked, even if the anchor ref re-renders.
        lastClickRef.current = { x: clientX, y: clientY };
        setShowSelector(true);
      }
    },
    [modelsLoading, models.length, model]
  );

  const handleCloseSelector = useCallback(() => {
    setShowSelector(false);
  }, []);

  const handleOpenCompactionSelector = useCallback(
    ({ clientX, clientY }: { clientX: number; clientY: number }) => {
      if (models.length > 0) {
        lastClickRef.current = { x: clientX, y: clientY };
        setShowCompactionSelector(true);
      }
    },
    [models.length]
  );

  const handleCloseCompactionSelector = useCallback(() => {
    setShowCompactionSelector(false);
  }, []);

  const handleOpenModeSelector = useCallback(
    ({ clientX, clientY }: { clientX: number; clientY: number }) => {
      lastClickRef.current = { x: clientX, y: clientY };
      setShowModeSelector(true);
    },
    []
  );

  const handleCloseModeSelector = useCallback(() => {
    setShowModeSelector(false);
  }, []);

  const handleOpenReasoningSelector = useCallback(
    ({ clientX, clientY }: { clientX: number; clientY: number }) => {
      // Both providers support reasoning levels (Ollama via its `think`
      // level, OpenAI-compatible via `reasoning.effort`), so any resolved
      // provider qualifies.
      const activeProvider = providers?.find((p) => p.id === activeProviderId) ?? providers?.[0];
      if (
        activeProvider?.provider === 'ollama' ||
        activeProvider?.provider === 'openai-compatible'
      ) {
        lastClickRef.current = { x: clientX, y: clientY };
        setShowReasoningSelector(true);
      }
    },
    [providers, activeProviderId]
  );

  const handleCloseReasoningSelector = useCallback(() => {
    setShowReasoningSelector(false);
  }, []);

  const handleOpenContextPopover = useCallback(
    ({ clientX, clientY }: { clientX: number; clientY: number }) => {
      lastClickRef.current = { x: clientX, y: clientY };
      setShowContextPopover(true);
    },
    []
  );

  const handleCloseContextPopover = useCallback(() => {
    setShowContextPopover(false);
  }, []);

  const handleThemeToggle = useCallback(() => {
    const next = isDark ? 'frutiger-aero' : 'dark';
    document.documentElement.dataset.theme = next;
    // Persist via cookie so the server-rendered <html data-theme=...> matches
    // on the next navigation. localStorage is also kept as a fallback for any
    // client-only reads (none today, but harmless).
    try {
      document.cookie = `locopilot-theme=${next}; path=/; max-age=31536000; SameSite=Lax`;
      localStorage.setItem('locopilot-theme', next);
    } catch {
      /* ignore */
    }
    setIsDark(!isDark);
  }, [isDark]);

  // Use the backend-provided token count. If we haven't received one yet
  // (briefly before the first SSE event) show 0 instead of a local guess.
  const totalTokens = tokenStats?.totalTokens ?? 0;
  // The window shown is the one the SERVER reports for the selected model
  // (the setting capped by the model's maximum, decided on the server). The
  // page computes nothing: until the server has answered the bar shows "—"
  // and no percentage — never a stand-in number (see contextWindow.ts).
  const contextWindow = describeContextWindow({
    effective: effectiveNumCtx,
    modelMax: modelMaxNumCtx,
  });
  const tokenLimit = contextWindow.limit;

  const pct = tokenLimit === null ? null : Math.round((totalTokens / tokenLimit) * 100);

  let tokenColorClass = 'statusbar-token-green';
  if (pct !== null && pct >= 90) tokenColorClass = 'statusbar-token-red';
  else if (pct !== null && pct >= 75) tokenColorClass = 'statusbar-token-yellow';

  // Mark whether we're showing an estimate or authoritative count.
  // Backend-driven estimates carry isEstimated=true; absent stats mean
  // we haven't heard from the backend yet (briefly before first SSE event).
  const isEstimated = tokenStats?.isEstimated ?? tokenStats === null;
  const sourceLabel = isEstimated ? '(est)' : '';

  // Tokens-per-second display. Precedence and formatting live in
  // resolveTpsDisplay (src/app/lib/tpsDisplay.ts): the live rough estimate
  // during streaming, the end-of-turn rate after it (tagged "(est)" when
  // derived from wall-clock time), and never the prompt-processing rate —
  // that measures a different phase and would badly mislead as "t/s".
  const tpsDisplay = resolveTpsDisplay(currentTps, tokenStats);
  const tpsLabel = tpsDisplay?.label ?? null;

  // "Model max" hint, from what the server reported: the maximum when it is
  // what limits the window, "unknown" when the server answered without one.
  // Nothing is inferred on the page.
  const modelMaxLabel =
    contextWindow.cappedAt === null
      ? contextWindow.maxUnknown
        ? '(model max unknown)'
        : null
      : `(model max: ${contextWindow.cappedAt.toLocaleString()})`;

  const normalizedCompletionMode = (completionMode || 'normal') as string;
  const iterations = maxPromptLoopIterations ?? 4;
  const maxLabel = iterations === 0 ? '∞' : String(iterations);
  const modeLabel =
    normalizedCompletionMode === 'prompt-loop' ? `Prompt loop (${maxLabel})` : 'Normal';

  // The conversation's own level, or the global default it inherits. The
  // store keeps the PIN (null = inherit) so a legacy row keeps following the
  // default; the display resolves it here.
  const effectiveReasoningEffort = reasoningEffort ?? defaultReasoningEffort;
  const reasoningLabel = REASONING_EFFORT_LABELS[displayedEffort(effectiveReasoningEffort)];

  return (
    <div className="statusbar">
      {currentSessionId !== null && streamingSessions.has(currentSessionId) && (
        <span className="statusbar-streaming">● Streaming</span>
      )}
      <button
        type="button"
        ref={contextUsageRef}
        className={`statusbar-token-button ${tokenColorClass}`}
        onClick={handleOpenContextPopover}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (contextUsageRef.current) {
              const rect = contextUsageRef.current.getBoundingClientRect();
              handleOpenContextPopover({ clientX: rect.left + rect.width / 2, clientY: rect.top });
            } else {
              handleOpenContextPopover({ clientX: 0, clientY: 0 });
            }
          }
        }}
        aria-haspopup="dialog"
        aria-expanded={showContextPopover}
        title="Show what is filling the context window"
      >
        {totalTokens}/{tokenLimit === null ? '—' : tokenLimit} tokens
        {pct === null ? '' : ` (${pct}%)`} {sourceLabel}
        {modelMaxLabel && <span className="statusbar-model-max"> {modelMaxLabel}</span>}
      </button>
      {tpsLabel && <span>{tpsLabel}</span>}
      <span>
        {modelsLoading ? (
          <span
            className="statusbar-model-loading"
            aria-live="polite"
            aria-label="Loading models"
            aria-busy="true"
          >
            <span className="statusbar-model-loading-dot" aria-hidden="true" />
            <span>Loading models…</span>
          </span>
        ) : (
          model && (
            <span
              ref={modelRef}
              className="statusbar-model"
              onClick={handleOpenSelector}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  // Keyboard activation: pass the anchor element's centre
                  // as the click point so the dropdown anchors sensibly.
                  if (modelRef.current) {
                    const rect = modelRef.current.getBoundingClientRect();
                    handleOpenSelector({
                      clientX: rect.left + rect.width / 2,
                      clientY: rect.top,
                    });
                  } else {
                    handleOpenSelector({ clientX: 0, clientY: 0 });
                  }
                }
              }}
            >
              Model: {model}
              {modelSwitchPending && (
                <span className="statusbar-model-switching" title="Applies at the next tool step">
                  {' '}
                  (switching…)
                </span>
              )}
            </span>
          )
        )}
        {model && !modelsLoading && (
          <span
            ref={compactionRef}
            className="statusbar-compaction"
            onClick={handleOpenCompactionSelector}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (compactionRef.current) {
                  const rect = compactionRef.current.getBoundingClientRect();
                  handleOpenCompactionSelector({
                    clientX: rect.left + rect.width / 2,
                    clientY: rect.top,
                  });
                } else {
                  handleOpenCompactionSelector({ clientX: 0, clientY: 0 });
                }
              }
            }}
          >
            / {effectiveCompactionModel || 'Same as main'}
          </span>
        )}
      </span>
      <span>
        <span
          ref={reasoningRef}
          className="statusbar-reasoning"
          onClick={handleOpenReasoningSelector}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              if (reasoningRef.current) {
                const rect = reasoningRef.current.getBoundingClientRect();
                handleOpenReasoningSelector({
                  clientX: rect.left + rect.width / 2,
                  clientY: rect.top,
                });
              } else {
                handleOpenReasoningSelector({ clientX: 0, clientY: 0 });
              }
            }
          }}
        >
          Reasoning: {reasoningLabel}
        </span>
      </span>
      <span>{messages.length} messages</span>
      <span>
        <span
          ref={modeRef}
          className="statusbar-mode"
          onClick={handleOpenModeSelector}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              // Keyboard activation: pass the anchor element's centre
              // as the click point so the dropdown anchors sensibly.
              if (modeRef.current) {
                const rect = modeRef.current.getBoundingClientRect();
                handleOpenModeSelector({
                  clientX: rect.left + rect.width / 2,
                  clientY: rect.top,
                });
              } else {
                handleOpenModeSelector({ clientX: 0, clientY: 0 });
              }
            }
          }}
        >
          Mode: {modeLabel}
        </span>
      </span>

      <ModelSelector
        anchorRef={modelRef}
        lastClickRef={lastClickRef}
        isOpen={showSelector}
        onClose={handleCloseSelector}
      />

      <ModelSelector
        anchorRef={compactionRef}
        lastClickRef={lastClickRef}
        isOpen={showCompactionSelector}
        onClose={handleCloseCompactionSelector}
        mode="compaction"
      />

      <CompletionModeSelector
        anchorRef={modeRef}
        lastClickRef={lastClickRef}
        isOpen={showModeSelector}
        onClose={handleCloseModeSelector}
      />

      <ReasoningEffortSelector
        anchorRef={reasoningRef}
        lastClickRef={lastClickRef}
        isOpen={showReasoningSelector}
        onClose={handleCloseReasoningSelector}
      />

      <ContextUsagePopover
        anchorRef={contextUsageRef}
        lastClickRef={lastClickRef}
        isOpen={showContextPopover}
        onClose={handleCloseContextPopover}
        breakdown={tokenStats?.contextBreakdown ?? null}
        usedTokens={totalTokens}
        limitTokens={tokenLimit}
        sessionId={currentSessionId}
        model={model}
        providerId={activeProviderId}
      />

      <button
        className="statusbar-theme-toggle"
        onClick={handleThemeToggle}
        title={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
        aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
      >
        {isDark ? '☀' : '🌙'}
      </button>
    </div>
  );
}
