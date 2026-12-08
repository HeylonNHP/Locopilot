/**
 * The ways a search engine can fail, as errors the model can read.
 *
 * Every message here is shown to the model as `search_error: <message>`, so it
 * says what happened in plain words and never contains a credential.
 * `SearchBlockedError` (a bot check) lives in `searchBlockedError.ts`.
 */

/** The engine cannot be tried at all (no key, no provider). Not a failed search. */
export class SearchEngineUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SearchEngineUnavailableError';
  }
}

/** The engine was asked and refused or failed. Carries the HTTP status when there was one. */
export class SearchEngineRequestError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'SearchEngineRequestError';
    this.status = status;
  }
}

export interface EngineFailure {
  /** The engine's label, for the message. */
  engine: string;
  error: unknown;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Raised when MORE THAN ONE engine was tried and none answered. When only one
 * engine was tried its own error is thrown unchanged instead, so a caller can
 * still tell a bot check (`SearchBlockedError`) from a bad key.
 */
export class SearchEnginesFailedError extends Error {
  readonly failures: readonly EngineFailure[];

  constructor(failures: readonly EngineFailure[]) {
    super(
      `Every search engine that was tried failed, so no results came back. ${failures
        .map((f) => `${f.engine}: ${messageOf(f.error)}`)
        .join(' ')}`
    );
    this.name = 'SearchEnginesFailedError';
    this.failures = failures;
  }
}
