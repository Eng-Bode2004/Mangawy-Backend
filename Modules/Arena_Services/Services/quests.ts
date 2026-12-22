// Daily and weekly quests and the seasonal event. Progress is always counted
// from the records; claiming only pays out what they already show.
import { AppError, notFound } from '../../../common/errors';
import { Duel, TriviaRound, XpEvent, type XpKind } from '../Models';
import { dayOf, seasonOf, weekOf, type Period, type SeasonName } from './time';
import { WIN_AT } from './trivia';
import { award } from './xp';

type Metric = 'episodes' | 'movies' | 'newSeries' | 'rounds' | 'triviaWins' | 'duels' | 'duelWins' | 'activeDays' | 'quests';
interface Quest {
  id: string;
  metric: Metric;
  target: number;
  xp: number;
}
export const DAILY_QUESTS: Quest[] = [
  { id: 'daily-episode', metric: 'episodes', target: 1, xp: 10 },
  { id: 'daily-trivia', metric: 'rounds', target: 1, xp: 10 },
  { id: 'daily-duel', metric: 'duels', target: 1, xp: 15 },
];
export const WEEKLY_QUESTS: Quest[] = [
  { id: 'weekly-episodes', metric: 'episodes', target: 5, xp: 60 },
  { id: 'weekly-new-series', metric: 'newSeries', target: 1, xp: 40 },
  { id: 'weekly-movie', metric: 'movies', target: 1, xp: 40 },
  { id: 'weekly-trivia', metric: 'triviaWins', target: 3, xp: 40 },
  { id: 'weekly-duels', metric: 'duelWins', target: 2, xp: 50 },
  { id: 'weekly-days', metric: 'activeDays', target: 4, xp: 50 },
];
export const SEASON_TASKS: Omit<Quest, 'xp'>[] = [
  { id: 'season-episodes', metric: 'episodes', target: 12 },
  { id: 'season-trivia', metric: 'triviaWins', target: 8 },
  { id: 'season-duels', metric: 'duelWins', target: 3 },
  { id: 'season-quests', metric: 'quests', target: 6 },
];
export const SEASON_XP = 150;
export const SEASON_BADGES: Record<SeasonName, string> = { winter: '❄️', spring: '🌸', summer: '🏖️', autumn: '🍁' };

/** Things that count as having been here that day (not collecting a reward). */
export const PLAYED: XpKind[] = ['EPISODE', 'TRIVIA', 'DUEL'];

async function measure(userId: string, { start, end }: Period): Promise<Record<Metric, number>> {
  const during = { $gte: start, $lt: end };
  const [events, triviaWins, duelWins] = await Promise.all([
    XpEvent.find({ user_id: userId, at: during }, { kind: 1, day: 1, anime_id: 1, is_movie: 1, ref: 1 }).lean(),
    TriviaRound.countDocuments({ user_id: userId, duel_id: null, finished_at: during, correct: { $gte: WIN_AT } }),
    Duel.countDocuments({ winner_id: userId, finished_at: during }),
  ]);
  const episodes = events.filter((e) => e.kind === 'EPISODE');
  const series = [...new Set(episodes.filter((e) => !e.is_movie).map((e) => e.anime_id))];
  const before = series.length ? await XpEvent.distinct('anime_id', { user_id: userId, kind: 'EPISODE', anime_id: { $in: series }, at: { $lt: start } }) : [];
  return {
    episodes: episodes.length,
    movies: episodes.filter((e) => e.is_movie).length,
    newSeries: series.length - before.length,
    rounds: events.filter((e) => e.kind === 'TRIVIA').length,
    triviaWins,
    duels: events.filter((e) => e.kind === 'DUEL').length,
    duelWins,
    activeDays: new Set(events.filter((e) => PLAYED.includes(e.kind)).map((e) => e.day)).size,
    quests: events.filter((e) => e.kind === 'QUEST').length,
  };
}

export async function quests(userId: string, now = new Date()) {
  const [day, week, season] = [dayOf(now), weekOf(now), seasonOf(now)];
  const [today, thisWeek, thisSeason, claims] = await Promise.all([
    measure(userId, day),
    measure(userId, week),
    measure(userId, season),
    XpEvent.find({ user_id: userId, kind: { $in: ['QUEST', 'SEASON'] }, at: { $gte: season.start < week.start ? season.start : week.start } }, { ref: 1 }).lean(),
  ]);
  const claimed = new Set(claims.map((c) => c.ref));
  const list = (qs: Quest[], done: Record<Metric, number>, key: string) =>
    qs.map((q) => ({ id: q.id, target: q.target, xp: q.xp, value: Math.min(done[q.metric], q.target), claimed: claimed.has(`${q.id}@${key}`) }));
  const tasks = SEASON_TASKS.map((t) => ({ id: t.id, target: t.target, value: Math.min(thisSeason[t.metric], t.target) }));
  return {
    daily: { endsAt: day.end, items: list(DAILY_QUESTS, today, day.key) },
    weekly: { endsAt: week.end, items: list(WEEKLY_QUESTS, thisWeek, week.key) },
    season: { id: 'season', name: season.name, badge: SEASON_BADGES[season.name], startsAt: season.start, endsAt: season.end, xp: SEASON_XP, tasks, claimed: claimed.has(season.key) },
  };
}

export async function claim(userId: string, id: string) {
  const now = new Date();
  const all = await quests(userId, now);
  const unfinished = () => new AppError('CONFLICT', 'This quest is not finished yet.', { details: { reason: 'NOT_FINISHED' } });
  if (id === 'season') {
    if (all.season.tasks.some((t) => t.value < t.target)) throw unfinished();
    await award(userId, 'SEASON', seasonOf(now).key, SEASON_XP, now);
    return { xp: SEASON_XP };
  }
  const daily = all.daily.items.find((q) => q.id === id);
  const q = daily ?? all.weekly.items.find((x) => x.id === id);
  if (!q) throw notFound('Quest');
  if (q.value < q.target) throw unfinished();
  await award(userId, 'QUEST', `${id}@${(daily ? dayOf(now) : weekOf(now)).key}`, q.xp, now);
  return { xp: q.xp };
}
