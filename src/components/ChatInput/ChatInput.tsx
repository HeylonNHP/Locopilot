'use client';
import Image from 'next/image';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import type { VisionSupportState } from '@/services/visionCache';
import type { LlmProvider } from '@/types/chatConfig';

import { useDictation } from '@/app/hooks/useDictation';
import { useInputHistory } from '@/app/hooks/useInputHistory';
import { type SendHandler } from '@/app/hooks/useSendHandler';
import { useChat } from '@/app/lib/chatStore';
import { randomId } from '@/app/lib/randomId';
import { DEFAULT_DICTATION_CONFIG } from '@/services/dictation/defaults';
import { SLASH_COMMANDS } from '@/services/slashCommands';

import './ChatInput.scss';

const SIZE_WARNING_BYTES = 25 * 1024 * 1024; // 25 MB — show warning badge above this
const TEXT_INLINE_LIMIT = 50_000; // chars — inject inline below this, upload above

/** Language hint derived from file extension for fenced code blocks. */
const EXT_LANG: Record<string, string> = {
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  jsx: 'jsx',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  go: 'go',
  java: 'java',
  c: 'c',
  cpp: 'cpp',
  cs: 'csharp',
  sh: 'bash',
  zsh: 'bash',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  md: 'markdown',
  html: 'html',
  css: 'css',
  scss: 'scss',
  sql: 'sql',
  xml: 'xml',
  txt: '',
};

function langFromFilename(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return EXT_LANG[ext] ?? '';
}

export type AttachmentType = 'image' | 'text' | 'pdf';

export interface Attachment {
  /** Stable per-attachment UI id — generated at attach time so repeated pastes
   *  of identically-named images (e.g. "image.png" from clipboard) are
   *  treated as distinct entries. */
  id: string;
  type: AttachmentType;
  name: string;
  mimeType: string;
  sizeBytes: number;
  /** Raw base64 (no data URI prefix) — populated for images. */
  base64?: string;
  /** Full UTF-8 content — populated for text/code files. */
  textContent?: string;
  /** Raw File object — kept for PDFs that need server-side extraction. */
  file?: File;
}

const ACCEPTED_MIME_PREFIXES = ['image/', 'text/'];
const ACCEPTED_EXTENSIONS = new Set([
  'pdf',
  'ts',
  'tsx',
  'js',
  'jsx',
  'py',
  'rb',
  'rs',
  'go',
  'java',
  'c',
  'cpp',
  'cs',
  'sh',
  'zsh',
  'json',
  'yaml',
  'yml',
  'toml',
  'md',
  'html',
  'css',
  'scss',
  'sql',
  'xml',
  'txt',
]);

function isAccepted(file: File): boolean {
  if (ACCEPTED_MIME_PREFIXES.some((p) => file.type.startsWith(p))) return true;
  if (file.type === 'application/pdf') return true;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return ACCEPTED_EXTENSIONS.has(ext);
}

function readFileAsText(file: File): Promise<string> {
  return file.text();
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => {
      const result = reader.result as string;
      // Strip the "data:...;base64," prefix — Ollama expects raw base64
      const comma = result.indexOf(',');
      resolve(comma === -1 ? result : result.slice(comma + 1));
    });
    reader.addEventListener('error', () => reject(reader.error));
    reader.readAsDataURL(file);
  });
}

interface Props {
  /**
   * Returns `false` when the input was NOT consumed (e.g. an unknown slash
   * command), which tells the composer to restore the text it optimistically
   * cleared. Anything else — including a promise that resolves later — leaves
   * the cleared composer alone.
   */
  onSend: SendHandler;
  disabled?: boolean;
  /**
   * The active model's vision (image-input) support, as known to
   * the server's `visionCache`. Used to render an inline warning
   * when the user attaches an image to a model that cannot accept
   * one. See `src/services/visionCache.ts` for the resolution
   * order; the `vision_unsupported` SSE event in
   * `useChatStream.ts` updates this state on a 400.
   */
  visionState?: VisionSupportState;
  /**
   * The active provider, used to decide whether to render the
   * "unconfirmed" hint in the `unknown` case. OpenAI-compatible
   * gets the hint; Ollama doesn't (because Ollama's `/api/show`
   * already reports capabilities, so `unknown` is unreachable in
   * practice there).
   */
  provider?: LlmProvider;
}

const MIN_TEXTAREA_HEIGHT = 44;
const MAX_TEXTAREA_HEIGHT = 200;

const useIsomorphicLayoutEffect =
  typeof globalThis.window === 'undefined' ? useEffect : useLayoutEffect;

// Some embedded runtimes (Electron/WebView2) attach a local file path to
// dropped File objects. Declare the extension so we can read it without
// falling back to `any`.
interface FileWithPath extends File {
  path?: string;
}

function extractPaths(e: React.DragEvent): string[] {
  const paths: string[] = [];

  // Method 1: text/plain — on Windows Explorer→Edge/Chrome this sometimes contains the full path.
  const plain = e.dataTransfer.getData('text/plain');
  if (plain) {
    const lines = plain.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (
        trimmed.length > 0 &&
        (trimmed.includes('\\') || trimmed.includes('/') || /^[A-Za-z]:[/\\]/.test(trimmed))
      ) {
        paths.push(trimmed);
      }
    }
  }

  if (paths.length > 0) {
    return paths;
  }

  // Method 2: text/uri-list — may contain file:///C:/... URLs.
  const uriList = e.dataTransfer.getData('text/uri-list');
  if (uriList) {
    const lines = uriList.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('file:///')) {
        let path = trimmed.slice('file:///'.length);
        try {
          path = decodeURIComponent(path);
        } catch {
          // leave as-is
        }
        // Convert forward slashes to backslashes on Windows-like paths
        if (/^[A-Za-z]:\//.test(path)) {
          path = path.replaceAll('/', '\\');
        }
        paths.push(path);
      }
    }
  }

  if (paths.length > 0) {
    return paths;
  }

  // Method 3: (file as FileWithPath).path — works in Electron/WebView2.
  // Method 4: fallback to file.name.
  const files = e.dataTransfer.files;
  for (const file of files) {
    if (!file) continue;
    const path = (file as FileWithPath).path ?? file.name;
    if (path) {
      paths.push(path);
    }
  }

  return paths;
}

export default function ChatInput({ onSend, disabled, visionState, provider }: Props) {
  const { state, dispatch } = useChat();
  // A steering message that was sent mid-turn, never got a `steer_applied`
  // ack and is not in the saved history (turn ended/aborted/errored first) is
  // put back here — but only in the composer of the conversation it came
  // from. The lazy initializer covers a composer that mounts with the text
  // already waiting; the effect below covers one that is already mounted
  // (the user was in another conversation when the turn ended).
  const restoreText =
    state.currentSessionId === null
      ? undefined
      : state.steerRestoreTexts.get(state.currentSessionId);
  const [input, setInput] = useState(() => restoreText ?? '');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** Where the caret belongs once the next inserted text is in the textarea. */
  const pendingCaretRef = useRef<number | null>(null);

  // Insert text at the caret with surrounding spaces, preserving the rest of
  // the draft and leaving the cursor right after the inserted text. Shared by
  // drag-and-drop paths and dictated speech. `keepOutsideFocus` leaves the
  // focus alone when the user is working somewhere outside the composer.
  const insertAtCaret = useCallback(
    (text: string, { keepOutsideFocus = false } = {}) => {
      const textarea = textareaRef.current;
      if (!textarea || !text) return;
      const start = textarea.selectionStart ?? 0;
      const end = textarea.selectionEnd ?? 0;
      const before = input.slice(0, start);
      const after = input.slice(end);

      let insert = text;
      if (before.length > 0 && !/\s$/.test(before)) {
        insert = ` ${insert}`;
      }
      if (after.length > 0 && !/^\s/.test(after)) {
        insert = `${insert} `;
      }

      const next = before + insert + after;
      const caret = start + insert.length;
      // Unchanged text never re-renders, so there is nothing to wait for.
      if (next === input) textarea.setSelectionRange(caret, caret);
      else pendingCaretRef.current = caret;
      setInput(next);
      requestAnimationFrame(() => {
        const focused = document.activeElement;
        const isOutside =
          focused !== null && focused !== document.body && !wrapRef.current?.contains(focused);
        if (!keepOutsideFocus || !isOutside) textarea.focus();
      });
    },
    [input]
  );

  const dictationConfig = state.dictation;
  const dictationEnabled =
    (dictationConfig?.enabled ?? false) && dictationConfig?.provider !== 'none' && !disabled;
  const dictation = useDictation({
    providerId: dictationConfig?.provider ?? 'web-speech-local',
    enabled: dictationEnabled,
    language: dictationConfig?.language ?? 'en-US',
    settings: {
      vocabulary: dictationConfig?.vocabulary ?? DEFAULT_DICTATION_CONFIG.vocabulary,
      unloadMinutes: dictationConfig?.unloadMinutes ?? DEFAULT_DICTATION_CONFIG.unloadMinutes,
    },
    onFinal: (text) => insertAtCaret(text, { keepOutsideFocus: true }),
  });
  const isRecording = dictation.status === 'listening' || dictation.status === 'processing';
  const isDictating =
    isRecording || dictation.status === 'downloading' || dictation.status === 'transcribing';

  const inputHistory = useInputHistory();

  useEffect(() => {
    if (restoreText === undefined || state.currentSessionId === null) return;
    setInput((current) =>
      current === ''
        ? restoreText
        : current.includes(restoreText)
          ? current
          : `${restoreText}\n${current}`
    );
    dispatch({ type: 'CLEAR_STEER_RESTORE', sessionId: state.currentSessionId });
  }, [restoreText, state.currentSessionId, dispatch]);

  const addAttachments = useCallback(async (files: File[]) => {
    const accepted = files.filter(isAccepted);
    if (accepted.length === 0) return;

    const next: Attachment[] = [];
    for (const file of accepted) {
      // randomId (not crypto.randomUUID directly): the latter is undefined
      // on plain HTTP, which is how the app is reached over the LAN.
      const id = randomId();
      const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
      const isImage = file.type.startsWith('image/');

      if (isPdf) {
        next.push({
          id,
          type: 'pdf',
          name: file.name,
          mimeType: file.type || 'application/pdf',
          sizeBytes: file.size,
          file,
        });
      } else if (isImage) {
        try {
          const base64 = await readFileAsBase64(file);
          next.push({
            id,
            type: 'image',
            name: file.name,
            mimeType: file.type,
            sizeBytes: file.size,
            base64,
          });
        } catch {
          // Skip unreadable images
        }
      } else {
        // Text / code file
        try {
          const textContent = await readFileAsText(file);
          next.push({
            id,
            type: 'text',
            name: file.name,
            mimeType: file.type || 'text/plain',
            sizeBytes: file.size,
            textContent,
          });
        } catch {
          // Skip unreadable files
        }
      }
    }

    if (next.length > 0) {
      setAttachments((prev) => [...prev, ...next]);
    }
  }, []);

  const resizeTextarea = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    // Measure the CONTENT height. A textarea's scrollHeight is
    // max(clientHeight, contentHeight), so with the box already clamped to
    // its 200 px maximum the content can never read as smaller — the
    // composer would only ever grow, and deleting the text left a tall
    // empty box with the first line clipped. Releasing the height first
    // (in the same synchronous task, so nothing paints in between) gives
    // the true content height.
    textarea.style.height = 'auto';
    const contentHeight = textarea.scrollHeight;

    const nextHeight = Math.min(Math.max(contentHeight, MIN_TEXTAREA_HEIGHT), MAX_TEXTAREA_HEIGHT);
    const nextHeightPx = `${nextHeight}px`;

    // No "skip if unchanged" guard here: the height has to be written back
    // unconditionally, because the measurement above released it to 'auto'.
    // That is safe with the ResizeObserver below — the observer is notified
    // of the *final* size at delivery time, which is stable, so it settles
    // after at most one extra round instead of oscillating.
    textarea.style.height = nextHeightPx;
    textarea.style.overflowY = contentHeight > MAX_TEXTAREA_HEIGHT ? 'auto' : 'hidden';
  }, []);

  // After React has written the value: any earlier and the write moves the caret.
  useIsomorphicLayoutEffect(() => {
    const caret = pendingCaretRef.current;
    if (caret === null) return;
    pendingCaretRef.current = null;
    textareaRef.current?.setSelectionRange(caret, caret);
  }, [input]);

  useIsomorphicLayoutEffect(() => {
    resizeTextarea();
  }, [input, disabled, resizeTextarea]);

  useEffect(() => {
    const textarea = textareaRef.current;

    if (!textarea || typeof ResizeObserver === 'undefined') {
      return;
    }

    const observer = new ResizeObserver(() => {
      resizeTextarea();
    });

    // Observe the textarea itself rather than its parent so we only react
    // to changes in the textarea's own bounding box (width changes from
    // window resize, etc.), avoiding spurious triggers from sibling layout.
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [resizeTextarea]);

  // Prevent browser from navigating to dropped files when the drop misses the textarea.
  useEffect(() => {
    const handleWindowDragOver = (e: DragEvent) => {
      if (
        e.dataTransfer &&
        (e.dataTransfer.types.includes('Files') ||
          (e.dataTransfer.items && [...e.dataTransfer.items].some((item) => item.kind === 'file')))
      ) {
        e.preventDefault();
      }
    };

    const handleWindowDrop = (e: DragEvent) => {
      if (
        e.dataTransfer &&
        (e.dataTransfer.types.includes('Files') ||
          (e.dataTransfer.items && [...e.dataTransfer.items].some((item) => item.kind === 'file')))
      ) {
        e.preventDefault();
      }
    };

    globalThis.addEventListener('dragover', handleWindowDragOver);
    globalThis.addEventListener('drop', handleWindowDrop);

    return () => {
      globalThis.removeEventListener('dragover', handleWindowDragOver);
      globalThis.removeEventListener('drop', handleWindowDrop);
    };
  }, []);

  const filtered = input.startsWith('/')
    ? SLASH_COMMANDS.filter((c) => c.command.toLowerCase().startsWith(input.toLowerCase()))
    : [];

  useEffect(() => {
    if (filtered.length > 0) {
      setShowSuggestions(true);
      setSelectedIndex(0);
    } else {
      setShowSuggestions(false);
    }
  }, [input]);

  const handleSubmit = () => {
    const text = input.trim();
    // Dictated text still on its way would be lost when the composer unmounts.
    if (disabled || dictation.holdSend()) return;
    if (!text && attachments.length === 0) return;

    // Clear optimistically, then restore if the send handler reports that
    // nothing was consumed (an unknown slash command, for example).
    // Clearing first — rather than waiting for the handler — means a slow or
    // long-running command can never wipe text the user typed in the
    // meantime.
    const submittedText = text;
    const submittedAttachments = attachments;
    setInput('');
    setAttachments([]);
    setShowSuggestions(false);

    void Promise.resolve(onSend(submittedText, submittedAttachments)).then((consumed) => {
      if (consumed !== false) return;
      // Nothing was sent: give the user their prompt back.
      setInput(submittedText);
      setAttachments(submittedAttachments);
      requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (!textarea) return;
        textarea.focus();
        const end = textarea.value.length;
        textarea.setSelectionRange(end, end);
      });
    });
  };

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const fileItems: File[] = [];
      for (const item of items) {
        if (item?.kind === 'file') {
          const f = item.getAsFile();
          if (f) fileItems.push(f);
        }
      }
      if (fileItems.length > 0) {
        e.preventDefault();
        void addAttachments(fileItems);
      }
      // Otherwise let the browser handle the paste normally (text)
    },
    [addAttachments]
  );

  const applySuggestion = (suggestion: string) => {
    setInput(`${suggestion} `);
    setShowSuggestions(false);
    textareaRef.current?.focus();
  };

  const moveCursorToEnd = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    requestAnimationFrame(() => {
      textarea.focus();
      const end = textarea.value.length;
      textarea.setSelectionRange(end, end);
    });
  }, []);

  const getCaretLine = useCallback((): number => {
    const textarea = textareaRef.current;
    if (!textarea) return 0;
    const value = textarea.value;
    const position = textarea.selectionStart ?? 0;
    const before = value.slice(0, position);
    return before.split('\n').length - 1;
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (showSuggestions && filtered.length > 0) {
      if (e.key === 'Tab' || e.key === 'Enter') {
        if (e.nativeEvent.isComposing) return;
        e.preventDefault();
        const suggestion = filtered[selectedIndex];
        if (suggestion) {
          applySuggestion(suggestion.command);
        }
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((i) => (i + 1) % filtered.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((i) => (i - 1 + filtered.length) % filtered.length);
        return;
      }
      if (e.key === 'Escape') {
        setShowSuggestions(false);
        return;
      }
    }

    // Up/Down arrow history navigation: recall previous user prompts like a
    // terminal. Only activate when the cursor is on the top/bottom line so
    // normal multi-line cursor movement still works.
    if (e.key === 'ArrowUp' && !inputHistory.isBrowsingHistory && getCaretLine() === 0) {
      const recalled = inputHistory.goBack(input);
      if (recalled !== null) {
        e.preventDefault();
        setInput(recalled);
        setAttachments([]);
        moveCursorToEnd();
      }
      return;
    }

    if (e.key === 'ArrowUp' && inputHistory.isBrowsingHistory) {
      const recalled = inputHistory.goBack(input);
      if (recalled !== null) {
        e.preventDefault();
        setInput(recalled);
        setAttachments([]);
        moveCursorToEnd();
      }
      return;
    }

    if (e.key === 'ArrowDown' && inputHistory.isBrowsingHistory) {
      const recalled = inputHistory.goForward(input);
      if (recalled !== null) {
        e.preventDefault();
        setInput(recalled);
        setAttachments([]);
        moveCursorToEnd();
      }
      return;
    }

    if (e.key === 'Escape' && inputHistory.isBrowsingHistory) {
      e.preventDefault();
      const draft = inputHistory.goForward(input);
      if (draft !== null) {
        setInput(draft);
        setAttachments([]);
        moveCursorToEnd();
      }
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      if (e.nativeEvent.isComposing) return;
      e.preventDefault();
      handleSubmit();
    }
  };

  // On the whole composer, so Esc also works with focus on the mic button.
  const handleDictationEscape = (e: React.KeyboardEvent) => {
    if (e.key !== 'Escape' || !(isDictating || dictation.isPreparing())) return;
    // In the textarea, Escape closes open suggestions first.
    if (e.target === textareaRef.current && showSuggestions && filtered.length > 0) return;
    e.preventDefault();
    e.stopPropagation();
    dictation.abort();
  };

  const handleDragOver = (e: React.DragEvent<HTMLTextAreaElement>) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setIsDragging(true);
  };

  const handleDragLeave = () => {
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLTextAreaElement>) => {
    e.preventDefault();
    setIsDragging(false);

    // Prefer actual File objects (drag from file manager)
    const droppedFiles = [...e.dataTransfer.files];
    const acceptedFiles = droppedFiles.filter(isAccepted);
    if (acceptedFiles.length > 0) {
      void addAttachments(acceptedFiles);
      return;
    }

    // Fall back to path-string extraction (drag from terminal / path text)
    const paths = extractPaths(e);
    if (paths.length === 0) {
      return;
    }

    insertAtCaret(paths.join('\n'));
  };

  return (
    <div ref={wrapRef} className="chat-input-wrap" onKeyDownCapture={handleDictationEscape}>
      {/* Hidden native file picker */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*,application/pdf,text/plain,text/markdown,text/html,text/css,.ts,.tsx,.js,.jsx,.py,.rb,.rs,.go,.java,.c,.cpp,.cs,.sh,.zsh,.json,.yaml,.yml,.toml,.md,.scss,.sql,.xml"
        style={{ display: 'none' }}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          if (files.length > 0) void addAttachments(files);
          // Reset so the same file can be re-added if removed
          e.target.value = '';
        }}
      />

      <div className={`chat-input-field-wrap${isDragging ? ' chat-input-drag-active' : ''}`}>
        {showSuggestions && (
          <div className="chat-input-suggestions">
            {filtered.map((s, i) => (
              <div
                key={s.command}
                onClick={() => applySuggestion(s.command)}
                onMouseEnter={() => setSelectedIndex(i)}
                className={`chat-input-suggestion-item${
                  i === selectedIndex ? ' chat-input-suggestion-active' : ''
                }`}
              >
                <span className="chat-input-suggestion-cmd">{s.command}</span>
                <span className="chat-input-suggestion-desc">{s.description}</span>
              </div>
            ))}
          </div>
        )}

        {/* Attachment preview strip */}
        {attachments.length > 0 && (
          <div className="chat-input-attachments">
            {attachments.map((att, _idx) => {
              const removeBtn = (
                <button
                  type="button"
                  className="chat-input-attachment-remove"
                  onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                  aria-label={`Remove ${att.name}`}
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="10"
                    height="10"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="3"
                    strokeLinecap="round"
                  >
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
              );
              if (att.type === 'image' && att.base64) {
                return (
                  <div key={att.id} className="chat-input-attachment-img-card" title={att.name}>
                    <Image
                      src={`data:${att.mimeType};base64,${att.base64}`}
                      alt={att.name}
                      className="chat-input-attachment-thumb"
                      fill
                      sizes="52px"
                      unoptimized
                    />
                    {att.sizeBytes > SIZE_WARNING_BYTES && (
                      <span
                        className="chat-input-attachment-warn"
                        title="Large file — will upload to server"
                      >
                        ⚠
                      </span>
                    )}
                    {removeBtn}
                  </div>
                );
              }
              return (
                <div
                  key={att.id}
                  className={`chat-input-attachment-chip chat-input-attachment-chip--${att.type}`}
                >
                  <span className="chat-input-attachment-icon">
                    {att.type === 'pdf' ? (
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                        <polyline points="14 2 14 8 20 8" />
                        <line x1="9" y1="13" x2="15" y2="13" />
                        <line x1="9" y1="17" x2="15" y2="17" />
                      </svg>
                    ) : (
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <polyline points="16 18 22 12 16 6" />
                        <polyline points="8 6 2 12 8 18" />
                      </svg>
                    )}
                  </span>
                  <span className="chat-input-attachment-name" title={att.name}>
                    {att.name}
                  </span>
                  {att.sizeBytes > SIZE_WARNING_BYTES && (
                    <span
                      className="chat-input-attachment-warn"
                      title="Large file — will upload to server"
                    >
                      ⚠
                    </span>
                  )}
                  {removeBtn}
                </div>
              );
            })}
          </div>
        )}

        {/*
          Vision-support inline warning. Rendered only when the user
          has actually attached at least one image, so the warning
          doesn't appear for text-only messages. Two states:

          - `visionState === 'unsupported'`: hard warning. The
            server's vision cache is confident the model will not
            accept the image; the next chat turn will strip it.

          - `visionState === 'unknown'` + `provider === 'openai-compatible'`:
            soft hint. The optimistic default has not yet been
            resolved for this model and the first request may fail.
            Ollama is excluded from the soft hint because its
            `/api/show` always reports capabilities, so an
            `unknown` state there is unexpected.

          The attach control stays enabled in both cases — the
          warning is informational, not a block.
        */}
        {attachments.some((att) => att.type === 'image') && visionState === 'unsupported' && (
          <div className="chat-input-vision-warn" role="status">
            ⚠ This model does not support image input. The image will be sent as a text description.
          </div>
        )}
        {attachments.some((att) => att.type === 'image') &&
          visionState === 'unknown' &&
          provider === 'openai-compatible' && (
            <div className="chat-input-vision-hint" role="status">
              ℹ Vision support unconfirmed for this model — the first request may fail.
            </div>
          )}

        {dictationEnabled && (isDictating || dictation.message !== null) && (
          <div className="chat-input-dictation-status" role="status" aria-live="polite">
            {dictation.status === 'listening'
              ? `🎙 Listening…${dictation.interimText ? ` ${dictation.interimText}` : ' (Esc to cancel)'}`
              : (dictation.message ?? 'Dictation unavailable.')}
          </div>
        )}

        <div
          className={`chat-input-textarea-wrap${dictationEnabled ? ' chat-input-textarea-wrap-dictation' : ''}`}
        >
          <textarea
            ref={textareaRef}
            className="chat-input-textarea"
            placeholder="Type a message..."
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            rows={1}
            disabled={disabled}
          />
          {dictationEnabled && (
            <button
              type="button"
              className={`chat-input-dictation-btn${isRecording ? ' chat-input-dictation-btn-active' : ''}`}
              onClick={dictation.toggle}
              disabled={disabled}
              title={isRecording ? 'Stop dictation' : 'Dictate with microphone'}
              aria-label={isRecording ? 'Stop dictation' : 'Dictate with microphone'}
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
                <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                <line x1="12" y1="19" x2="12" y2="23" />
                <line x1="8" y1="23" x2="16" y2="23" />
              </svg>
            </button>
          )}
          {/* Paperclip button — inside the textarea, bottom-left */}
          <button
            type="button"
            className="chat-input-attach-btn"
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled}
            title="Attach file or image"
            aria-label="Attach file or image"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
            </svg>
          </button>
        </div>
      </div>

      <button
        className={`chat-input-send chat-input-send-${disabled ? 'disabled' : 'active'}`}
        onClick={handleSubmit}
        disabled={disabled}
      >
        Send
      </button>
    </div>
  );
}

export { langFromFilename, TEXT_INLINE_LIMIT };
