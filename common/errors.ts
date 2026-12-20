// One error type for the whole API. The error middleware turns it into
// `{ error: { code, message, field?, details? } }` with the right status.

export type ErrorCode =
  | 'VALIDATION_FAILED'
  | 'UNAUTHENTICATED'
  | 'INVALID_CREDENTIALS'
  | 'INVALID_TOKEN'
  | 'TWO_FACTOR_REQUIRED'
  | 'INVALID_TWO_FACTOR_CODE'
  | 'FORBIDDEN'
  | 'ACCOUNT_DISABLED'
  | 'ACCOUNT_LOCKED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'PROVIDER_NOT_CONFIGURED'
  | 'SUBSCRIPTION_REQUIRED'
  | 'TERRITORY_RESTRICTED'
  | 'LICENSE_UNAVAILABLE'
  | 'STREAM_UNAVAILABLE'
  | 'SESSION_EXPIRED'
  | 'STARTING'
  | 'STORAGE_UNAVAILABLE'
  | 'INTERNAL';

const STATUS: Record<ErrorCode, number> = {
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  INVALID_CREDENTIALS: 401,
  INVALID_TOKEN: 401,
  TWO_FACTOR_REQUIRED: 401,
  INVALID_TWO_FACTOR_CODE: 401,
  FORBIDDEN: 403,
  ACCOUNT_DISABLED: 403,
  ACCOUNT_LOCKED: 423,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  PROVIDER_NOT_CONFIGURED: 503,
  SUBSCRIPTION_REQUIRED: 402,
  TERRITORY_RESTRICTED: 451,
  LICENSE_UNAVAILABLE: 451,
  STREAM_UNAVAILABLE: 503,
  SESSION_EXPIRED: 410,
  STARTING: 503,
  STORAGE_UNAVAILABLE: 503,
  INTERNAL: 500,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly field?: string;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, opts: { field?: string; details?: unknown } = {}) {
    super(message);
    this.code = code;
    this.status = STATUS[code];
    this.field = opts.field;
    this.details = opts.details;
  }
}

export const notFound = (what = 'Resource') => new AppError('NOT_FOUND', `${what} not found.`);
export const forbidden = (message = 'You are not allowed to do this.') => new AppError('FORBIDDEN', message);

/** MongoDB duplicate-key error → which field clashed. */
export function duplicateKeyField(e: unknown): string | null {
  const err = e as { code?: number; keyPattern?: Record<string, unknown> };
  if (err?.code !== 11000) return null;
  const keys = Object.keys(err.keyPattern ?? {});
  return keys.find((k) => k !== 'provider') ?? keys[0] ?? 'value';
}
