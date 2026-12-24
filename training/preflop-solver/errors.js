// The preflop solver's error type and codes (pure).
export class PreflopError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PreflopError';
    this.code = code;
  }
}

/** A spec, table or option outside the supported range (DESIGN §1). */
export const invalid = (message) => new PreflopError('PREFLOP_SPEC_INVALID', message);
/** A broken internal invariant: a bug, never a user error. */
export const internal = (message) => new PreflopError('PREFLOP_INTERNAL', message);
