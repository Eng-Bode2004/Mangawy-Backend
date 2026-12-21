import { Router } from 'express';
import { z } from 'zod';
import { authenticate, auth } from '../../Identity_Services/Middleware/authenticate';
import { rateLimit } from '../../Identity_Services/Middleware/rateLimit';
import { validate } from '../../Identity_Services/Middleware/validate';
import { apiBaseOf } from '../../../common/http';
import { animeProgress, continueWatching, markWatched, resumePoint, updateProgress, watchHistory } from '../Services/progress';

const uuid = z.uuid();

/** /progress: watch position sync, resume points, "continue watching". */
export function progressRouter() {
  const r = Router();
  r.use(authenticate);
  const limit = rateLimit({ name: 'progress', windowMs: 60_000, max: 120, keyBy: (req) => req.auth?.userId ?? req.ip ?? '' });

  r.put(
    '/episodes/:episodeId',
    limit,
    validate({
      params: z.object({ episodeId: uuid }),
      body: z.object({ positionSeconds: z.number().min(0).max(100_000), durationSeconds: z.number().min(0).max(100_000).optional(), clientUpdatedAt: z.coerce.date().optional() }),
    }),
    async (req, res) => {
      res.json(await updateProgress({ userId: auth(req).userId, episodeId: req.params.episodeId as string, ...req.body }));
    },
  );
  r.post('/episodes/:episodeId/complete', limit, validate({ params: z.object({ episodeId: uuid }) }), async (req, res) => {
    res.json(await markWatched(auth(req).userId, req.params.episodeId as string));
  });
  r.get('/episodes/:episodeId', validate({ params: z.object({ episodeId: uuid }) }), async (req, res) => {
    res.json(await resumePoint(auth(req).userId, req.params.episodeId as string));
  });
  r.get('/anime/:animeId', validate({ params: z.object({ animeId: uuid }) }), async (req, res) => {
    res.json(await animeProgress(auth(req).userId, req.params.animeId as string));
  });
  r.get('/continue', async (req, res) => {
    res.json({ items: await continueWatching(auth(req).userId) });
  });
  r.get('/history', async (req, res) => {
    res.json({ items: await watchHistory(auth(req).userId, apiBaseOf(req)) });
  });
  return r;
}
