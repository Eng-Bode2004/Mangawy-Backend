import { Router } from 'express';
import { z } from 'zod';
import { apiBaseOf } from '../../../common/http';
import { rateLimit } from '../../Identity_Services/Middleware/rateLimit';
import { validate } from '../../Identity_Services/Middleware/validate';
import { aiConfigured, companionReply } from '../Services/companion';

const short = (max: number) => z.string().trim().max(max);

const replyBody = z.object({
  message: z.string().trim().min(1).max(1000),
  locale: z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/).default('ar'),
  spoilers: z.boolean().default(false),
  history: z
    .array(z.object({ role: z.enum(['user', 'mawy']), text: short(2000) }))
    .max(30)
    .default([]),
  user: z
    .object({
      name: short(60).optional(),
      watchedUpTo: z.record(short(80), z.number().int().min(0).max(100_000)).optional(),
      watching: z.array(short(80)).max(50).optional(),
      favouriteCharacters: z.array(short(80)).max(30).optional(),
      watchlist: z.array(short(80)).max(100).optional(),
      personality: z.array(short(40)).max(10).optional(),
    })
    .passthrough()
    .optional(),
});

/** /ai: Mawy, the companion shared by the website and the app. */
export function aiRouter() {
  const r = Router();
  r.get('/companion/status', (_req, res) => res.json({ engine: aiConfigured() ? 'claude' : 'catalogue' }));
  r.post('/companion/reply', rateLimit({ name: 'companion', windowMs: 60_000, max: 20 }), validate({ body: replyBody }), async (req, res) => res.json(await companionReply(req.body, apiBaseOf(req))));
  return r;
}
