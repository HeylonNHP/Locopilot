/**
 * One-line summaries for the collapsed sections of the Settings modal.
 *
 * Pure, so the wording is tested without rendering the modal. Each takes the
 * values the modal already holds (what is on screen, edited or not), so a
 * collapsed header always describes what Save would write.
 */

/** "Qwen, compaction: default" - the model and what compacts the conversation. */
export function modelsSummary(args: {
  modelLabel: string | null;
  /** `null` = use the default, `''` = same as the main model, else a model name. */
  compactionModel: string | null;
  compactionLabel?: string | null;
}): string {
  const main = args.modelLabel || 'no model';
  let compaction: string;
  if (args.compactionModel === null) compaction = 'default';
  else if (args.compactionModel === '') compaction = 'same as main';
  else compaction = args.compactionLabel || args.compactionModel;
  return `${main} · compaction: ${compaction}`;
}

/** "1,024,000 tokens", or nothing while the size has not loaded or is not a number. */
export function contextSummary(numCtx: string): string {
  const n = Number(numCtx);
  if (!numCtx.trim() || !Number.isFinite(n) || n <= 0) return '';
  return `${Math.round(n).toLocaleString('en-US')} tokens`;
}

export function safetySummary(args: { yolo: boolean; redactSecrets: boolean }): string {
  const mode = args.yolo ? 'YOLO' : 'asks before commands';
  return `${mode} · secrets ${args.redactSecrets ? 'redacted' : 'raw'}`;
}

export function webSearchSummary(args: { enabledEngines: number; citeSources: boolean }): string {
  const engines =
    args.enabledEngines === 0
      ? 'no engines enabled'
      : `${args.enabledEngines} engine${args.enabledEngines === 1 ? '' : 's'}`;
  return `${engines} · citations ${args.citeSources ? 'on' : 'off'}`;
}

export function promptSummary(promptTimestamps: boolean): string {
  return promptTimestamps ? 'timestamps sent' : 'timestamps hidden';
}

export function dictationSummary(args: { enabled: boolean; provider: string }): string {
  if (!args.enabled || args.provider === 'none') return 'off';
  if (args.provider === 'browser-whisper') return 'Whisper in the browser';
  return args.provider === 'web-speech-local' ? 'on-device Web Speech' : args.provider;
}

export function providersSummary(count: number): string {
  if (count === 0) return 'none yet';
  return `${count} provider${count === 1 ? '' : 's'}`;
}

/** Advanced holds fields nobody needs often, so it says what is inside rather than a state. */
export const ADVANCED_SUMMARY = 'tokens, timeouts, page limit';
