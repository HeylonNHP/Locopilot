import { setSectionOpen } from './openSections';

interface FocusableDocument {
  getElementById(id: string): { focus(): void; scrollIntoView?: (o?: object) => void } | null;
}

/**
 * Make a Settings field visible and focus it: open the section that holds it
 * (remembered like any other choice the user makes) and, once React has shown
 * the section, focus the field. Used when Save refuses a value, so the
 * message is never about a field the user cannot see.
 *
 * `schedule` and `doc` are injectable for tests.
 */
export function revealSettingsField(
  sectionId: string,
  fieldId: string,
  schedule: (fn: () => void) => void = (fn) => void setTimeout(fn, 0),
  doc: FocusableDocument | undefined = typeof document === 'undefined' ? undefined : document
): void {
  setSectionOpen(sectionId, true);
  schedule(() => {
    const field = doc?.getElementById(fieldId);
    field?.scrollIntoView?.({ block: 'center' });
    field?.focus();
  });
}
