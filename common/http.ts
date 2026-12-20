import type { NextFunction, Request, Response } from 'express';
import { AppError, duplicateKeyField } from './errors';

export function notFoundHandler(req: Request, _res: Response, next: NextFunction) {
  next(new AppError('NOT_FOUND', `No route for ${req.method} ${req.path}`));
}

/** The cause, only for people signed in to the admin dashboard: one line, without credentials. */
function adminReason(err: unknown, req: Request) {
  if (req.auth?.sessionKind !== 'ADMIN') return '';
  const line = String((err as Error)?.message ?? err)
    .split('\n')[0]!
    .replace(/\/\/[^/@\s]+@/g, '//***@')
    .slice(0, 300);
  return line ? ` (${line})` : '';
}

/** Last middleware: every error becomes `{ error: { code, message, field?, details? } }`. */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  let e: AppError;
  if (err instanceof AppError) e = err;
  else if (duplicateKeyField(err)) e = new AppError('CONFLICT', 'This value is already taken.', { field: duplicateKeyField(err) ?? undefined });
  else if ((err as { name?: string })?.name === 'ValidationError') {
    const first = Object.values((err as { errors: Record<string, { path: string; message: string }> }).errors)[0];
    e = new AppError('VALIDATION_FAILED', first?.message ?? 'Invalid value.', { field: first?.path });
  } else if ((err as { type?: string })?.type === 'entity.parse.failed') {
    e = new AppError('VALIDATION_FAILED', 'The request body is not valid JSON.');
  } else if ((err as { type?: string })?.type === 'entity.too.large') {
    e = new AppError('VALIDATION_FAILED', 'The request is too large.');
  } else if ((err as { type?: string })?.type === 'request.aborted' || (err as { type?: string })?.type === 'request.size.invalid') {
    e = new AppError('VALIDATION_FAILED', 'The connection dropped before the whole request arrived. Try again.');
  } else {
    console.error(`[error] ${req.method} ${req.originalUrl}`, err);
    e = new AppError('INTERNAL', `Something went wrong on our side.${adminReason(err, req)}`);
  }
  res.status(e.status).json({ error: { code: e.code, message: e.message, ...(e.field ? { field: e.field } : {}), ...(e.details ? { details: e.details } : {}) } });
}

/** Absolute API origin for URLs handed to clients (PUBLIC_API_URL, else this request's host). */
export function apiBaseOf(req: Request): string {
  const configured = (process.env.PUBLIC_API_URL ?? '').replace(/\/+$/, '');
  return configured || `${req.protocol}://${req.get('host')}`;
}
