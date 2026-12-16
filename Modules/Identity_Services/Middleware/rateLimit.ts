import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../../common/errors';

/**
 * Fixed-window limiter kept in memory, per IP (and per email for sign-in).
 * Good for one server; use Redis (infrastructure/cache) when running several.
 */
export function rateLimit(opts: { name: string; windowMs: number; max: number; keyBy?: (req: Request) => string }) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    if (process.env.DISABLE_RATE_LIMIT === '1') return next();
    const now = Date.now();
    const key = `${opts.name}:${opts.keyBy ? opts.keyBy(req) : req.ip}`;
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + opts.windowMs };
      hits.set(key, entry);
      if (hits.size > 50_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    }
    entry.count += 1;
    res.setHeader('RateLimit-Limit', String(opts.max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, opts.max - entry.count)));
    if (entry.count > opts.max) {
      const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      throw new AppError('RATE_LIMITED', 'Too many requests. Try again in a moment.', { details: { retryAfterSeconds: retryAfter } });
    }
    next();
  };
}

export const byIpAndEmail = (req: Request) => `${req.ip}:${String(req.body?.email ?? '').toLowerCase()}`;
