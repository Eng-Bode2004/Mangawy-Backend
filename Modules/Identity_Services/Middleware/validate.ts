import type { NextFunction, Request, Response } from 'express';
import { z, type ZodType } from 'zod';
import { AppError } from '../../../common/errors';

/**
 * Checks body / params / query against Zod schemas. The parsed (trimmed,
 * defaulted) values replace req.body and req.params; the parsed query is in
 * res.locals.query (Express 5 makes req.query read-only).
 */
export const validate =
  (schemas: { body?: ZodType; params?: ZodType; query?: ZodType }) => (req: Request, res: Response, next: NextFunction) => {
    for (const part of ['body', 'params', 'query'] as const) {
      const schema = schemas[part];
      if (!schema) continue;
      const result = schema.safeParse(part === 'body' ? (req.body ?? {}) : req[part]);
      if (!result.success) {
        const first = result.error.issues[0];
        throw new AppError('VALIDATION_FAILED', first?.message ?? 'Invalid request.', {
          field: first?.path.join('.') || undefined,
          details: z.flattenError(result.error).fieldErrors,
        });
      }
      if (part === 'query') res.locals.query = result.data;
      else if (part === 'params') Object.assign(req.params, result.data);
      else req.body = result.data;
    }
    next();
  };
