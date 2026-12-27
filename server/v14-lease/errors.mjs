// Structured, credential-free error type shared by all P1-08 modules.
export class LeaseError extends Error {
  /**
   * @param {string} code stable machine-readable code (e.g. FENCING_TOKEN_STALE)
   * @param {string} message human-readable, sanitized message (never contains remote URLs/tokens/abs paths)
   * @param {Record<string, unknown>} [details] structured payload (holder, conflicts, outOfScope, ...)
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'LeaseError';
    this.code = code;
    this.details = details ?? {};
    if (Error.captureStackTrace) Error.captureStackTrace(this, LeaseError);
  }

  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export function isLeaseError(value) {
  return value instanceof LeaseError || Boolean(value && value.name === 'LeaseError' && typeof value.code === 'string');
}

export function fail(code, message, details = {}) {
  throw new LeaseError(code, message, details);
}
