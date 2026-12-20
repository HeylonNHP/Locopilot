'use client';

import { type ReactNode, useId, useState } from 'react';

import { setSectionOpen, useOpenSections } from './openSections';

interface SettingsSectionProps {
  /**
   * Stable id. With one, the user's choice is remembered across reloads
   * (`openSections.ts`) and `defaultOpen` applies only until they choose.
   */
  id?: string;
  /** Section title shown in the header. */
  title: string;
  /** One line shown beside the title while the section is collapsed. */
  summary?: string;
  /** Initial state when the section is not controlled. Default: collapsed. */
  defaultOpen?: boolean;
  /** Controlled state. When given, the caller owns it and must handle `onToggle`. */
  open?: boolean;
  onToggle?: (open: boolean) => void;
  children: ReactNode;
}

/**
 * A collapsible group of settings.
 *
 * The content stays MOUNTED while collapsed (hidden, not removed): the fields
 * in it hold local state in the modal and are validated on Save, so they must
 * not be unmounted. It works uncontrolled (`defaultOpen`) or controlled
 * (`open` + `onToggle`). With an `id` it is remembered across reloads.
 */
export default function SettingsSection({
  id,
  title,
  summary,
  defaultOpen = false,
  open,
  onToggle,
  children,
}: SettingsSectionProps) {
  const contentId = useId();
  const [innerOpen, setInnerOpen] = useState(defaultOpen);
  const remembered = useOpenSections();
  const rememberedOpen = id === undefined ? undefined : remembered[id];
  const expanded = open ?? rememberedOpen ?? (id === undefined ? innerOpen : defaultOpen);

  const toggle = () => {
    const next = !expanded;
    if (open === undefined) {
      if (id === undefined) setInnerOpen(next);
      else setSectionOpen(id, next);
    }
    onToggle?.(next);
  };

  return (
    <section className="settings-section">
      <button
        type="button"
        className="settings-section-header"
        onClick={toggle}
        aria-expanded={expanded}
        aria-controls={contentId}
      >
        <svg
          className="settings-section-chevron"
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          focusable="false"
        >
          <path
            d="M4 6l4 4 4-4"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span className="settings-section-title">{title}</span>
        {!expanded && summary && <span className="settings-section-summary">{summary}</span>}
      </button>
      <div id={contentId} className="settings-section-body" hidden={!expanded}>
        {children}
      </div>
    </section>
  );
}
