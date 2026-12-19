/**
 * Call just before writing a user's file, and do NOT hand the signal to the
 * write itself: a write cancelled part-way leaves the file empty or cut short.
 * Stop takes effect before the write starts or after it has finished.
 */
export function stopBeforeWriting(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}
