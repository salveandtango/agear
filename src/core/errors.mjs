export const SCHEMA_VERSION = 1;

export const EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  ACTION_REQUIRED: 2,
  SECRET_BLOCKED: 3,
  NOT_INITIALIZED: 4,
});

/**
 * Structured CLI error carrying a semantic exit code and machine-readable metadata.
 */
export class AgearError extends Error {
  constructor(message, {
    exitCode = EXIT_CODES.ERROR,
    code = 'ERROR',
    details = null,
    nextActions = [],
    suppressPrefix = false,
    warnings = [],
    syncMode = null,
    pullOnly = false,
  } = {}) {
    super(message);
    this.name = 'AgearError';
    this.exitCode = exitCode;
    this.code = code;
    this.details = details;
    this.nextActions = Array.isArray(nextActions) ? nextActions : [];
    this.suppressPrefix = Boolean(suppressPrefix);
    this.warnings = Array.isArray(warnings) ? warnings : [];
    this.syncMode = syncMode ?? null;
    this.pullOnly = Boolean(pullOnly);
  }
}

/**
 * Create a versioned JSON response object with schema_version: 1.
 */
export function jsonEnvelope(payload = {}, {
  ok = true,
  code = ok ? 'OK' : 'ERROR',
  warnings = [],
  nextActions = [],
} = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    ok,
    code,
    ...payload,
    ...(warnings.length ? { warnings } : {}),
    ...(nextActions.length ? { next_actions: nextActions } : {}),
  };
}
