import { Router, type Request } from 'express';
import { z } from 'zod';
import { apiBaseOf } from '../../../common/http';
import { auth, authenticate } from '../../Identity_Services/Middleware/authenticate';
import { rateLimit } from '../../Identity_Services/Middleware/rateLimit';
import { validate } from '../../Identity_Services/Middleware/validate';
import * as duels from '../Services/duels';
import { leaderboard, overview, setHidden } from '../Services/players';
import { claim } from '../Services/quests';
import * as trivia from '../Services/trivia';

const id = z.object({ id: z.uuid() });
const me = (req: Request) => auth(req).userId;
const param = (req: Request) => req.params.id as string;
const perUser = (name: string, max: number) => rateLimit({ name: `arena-${name}`, max, windowMs: 60_000, keyBy: (req) => req.auth?.userId ?? req.ip ?? '' });

/** /arena: XP, quests, leaderboards, trivia and duels. */
export function arenaRouter() {
  const r = Router();
  r.use(authenticate, perUser('all', 240));

  r.get('/me', async (req, res) => void res.json(await overview(me(req))));
  r.patch('/me', validate({ body: z.object({ hidden: z.boolean() }) }), async (req, res) => {
    await setHidden(me(req), req.body.hidden);
    res.json({ hidden: req.body.hidden });
  });
  r.post('/quests/:quest/claim', validate({ params: z.object({ quest: z.string().max(40) }) }), async (req, res) => {
    res.json(await claim(me(req), req.params.quest as string));
  });
  r.get('/leaderboard', validate({ query: z.object({ span: z.enum(['week', 'season', 'all']).default('week'), group: z.enum(['everyone', 'groups']).default('everyone') }) }), async (req, res) => {
    res.json(await leaderboard(me(req), res.locals.query.span, res.locals.query.group));
  });

  // ── Trivia ──
  r.post('/trivia', perUser('trivia', 20), async (req, res) => void res.json(await trivia.startRound(me(req), apiBaseOf(req))));
  r.post('/rounds/:id/question', validate({ params: id }), async (req, res) => void res.json(await trivia.openQuestion(param(req), me(req), apiBaseOf(req))));
  r.post('/rounds/:id/answer', validate({ params: id, body: z.object({ index: z.number().int().min(0).max(20), choice: z.number().int().min(0).max(5).nullable() }) }), async (req, res) => {
    res.json(await trivia.answer(param(req), me(req), req.body.index, req.body.choice, apiBaseOf(req)));
  });

  // ── Duels ──
  const start = perUser('duel', 15);
  r.get('/duels', async (req, res) => void res.json({ items: await duels.myDuels(me(req)) }));
  r.post('/duels/find', start, async (req, res) => void res.json(await duels.findOpponent(me(req))));
  r.post('/duels/link', start, async (req, res) => void res.status(201).json(await duels.linkDuel(me(req))));
  r.post('/duels/challenge', start, validate({ body: z.object({ userId: z.uuid() }) }), async (req, res) => {
    res.status(201).json(await duels.challenge(me(req), req.body.userId));
  });
  r.get('/duels/:id', validate({ params: id }), async (req, res) => void res.json(await duels.oneDuel(param(req), me(req))));
  r.post('/duels/:id/accept', start, validate({ params: id }), async (req, res) => void res.json(await duels.accept(param(req), me(req))));
  r.post('/duels/:id/decline', validate({ params: id }), async (req, res) => {
    await duels.decline(param(req), me(req));
    res.json({ declined: true });
  });
  r.post('/duels/:id/play', validate({ params: id }), async (req, res) => void res.json(await duels.play(param(req), me(req), apiBaseOf(req))));
  return r;
}
