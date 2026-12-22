// Daily and weekly quests and the seasonal event. Progress is always counted
// from the records; claiming only pays out what they already show.
//   Every day each player gets one quest from each of three lists, and may swap
//   one of them. The week has three fixed quests and three that change.
//   Collecting a whole list pays a bonus.
import { AppError, notFound } from '../../../common/errors';
import { ArenaPlayer, Duel, TriviaRound, XpEvent, type XpKind } from '../Models';
import { dayOf, seasonOf, weekOf, type Period, type SeasonName } from './time';
import { WON } from './trivia';
import { award } from './xp';

type Metric = 'episodes' | 'movies' | 'newSeries' | 'series' | 'rounds' | 'triviaWins' | 'right' | 'perfect' | 'dailies' | 'survival' | 'duels' | 'duelWins' | 'activeDays' | 'quests';
export interface Quest {
  id: string;
  metric: Metric;
  target: number;
  xp: number;
}
export const DAILY_LISTS: Quest[][] = [
  [
    { id: 'daily-episode', metric: 'episodes', target: 1, xp: 10 },
    { id: 'daily-episodes', metric: 'episodes', target: 2, xp: 20 },
    { id: 'daily-series', metric: 'series', target: 2, xp: 20 },
  ],
  [
    { id: 'daily-challenge', metric: 'dailies', target: 1, xp: 15 },
    { id: 'daily-trivia', metric: 'rounds', target: 2, xp: 15 },
    { id: 'daily-survival', metric: 'survival', target: 8, xp: 15 },
  ],
  [
    { id: 'daily-duel', metric: 'duels', target: 1, xp: 15 },
    { id: 'daily-right', metric: 'right', target: 10, xp: 15 },
    { id: 'daily-win', metric: 'triviaWins', target: 1, xp: 15 },
  ],
];
export const WEEKLY_FIXED: Quest[] = [
  { id: 'weekly-episodes', metric: 'episodes', target: 5, xp: 60 },
  { id: 'weekly-new-series', metric: 'newSeries', target: 1, xp: 40 },
  { id: 'weekly-days', metric: 'activeDays', target: 4, xp: 50 },
];
export const WEEKLY_CHANGING: Quest[] = [
  { id: 'weekly-movie', metric: 'movies', target: 1, xp: 40 },
  { id: 'weekly-trivia', metric: 'triviaWins', target: 3, xp: 40 },
  { id: 'weekly-duels', metric: 'duelWins', target: 2, xp: 50 },
  { id: 'weekly-challenge', metric: 'dailies', target: 4, xp: 50 },
  { id: 'weekly-survival', metric: 'survival', target: 15, xp: 50 },
  { id: 'weekly-right', metric: 'right', target: 40, xp: 50 },
  { id: 'weekly-perfect', metric: 'perfect', target: 1, xp: 40 },
];
export const BONUS = { daily: 25, weekly: 80 } as const;
export const SEASON_TASKS: Omit<Quest, 'xp'>[] = [
  { id: 'season-episodes', metric: 'episodes', target: 12 },
  { id: 'season-trivia', metric: 'triviaWins', target: 8 },
  { id: 'season-duels', metric: 'duelWins', target: 3 },
  { id: 'season-quests', metric: 'quests', target: 6 },
];
export const SEASON_XP = 150;
export const SEASON_BADGES: Record<SeasonName, string> = { winter: '❄️', spring: '🌸', summer: '🏖️', autumn: '🍁' };

/** Also for quests that are not on anyone's list right now (in the latest XP). */
export const targetOf = (id: string) => [...DAILY_LISTS.flat(), ...WEEKLY_FIXED, ...WEEKLY_CHANGING].find((q) => q.id === id)?.target ?? 0;

/** Things that count as having been here that day (not collecting a reward). */
export const PLAYED: XpKind[] = ['EPISODE', 'TRIVIA', 'DUEL'];

/** Always the same number for the same text, spread evenly (FNV-1a). */
function numberOf(text: string) {
  let h = 0x811c9dc5;
  for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
  return (h ^ (h >>> 15)) >>> 0;
}

/** This player's three quests of the day. `swapped`: the list whose quest they changed. */
export function dailyFor(userId: string, day: string, swapped: number | null = null): Quest[] {
  return DAILY_LISTS.map((list, i) => list[(numberOf(`${userId}|${day}|${i}`) + (swapped === i ? 1 : 0)) % list.length]!);
}
/** The same for everyone, so people can talk about them. */
export function weeklyFor(week: string): Quest[] {
  const changing = [...WEEKLY_CHANGING].sort((a, b) => numberOf(`${week}|${a.id}`) - numberOf(`${week}|${b.id}`)).slice(0, 3);
  return [...WEEKLY_FIXED, ...changing];
}
const swapOf = (swapped: string | null | undefined, day: string) => (swapped?.startsWith(`${day}:`) ? Number(swapped.slice(day.length + 1)) : null);

export async function measure(userId: string, { start, end }: Pick<Period, 'start' | 'end'>): Promise<Record<Metric, number>> {
  const during = { $gte: start, $lt: end };
  const mine = { user_id: userId, finished_at: during };
  const [events, [rounds], triviaWins, duelWins] = await Promise.all([
    XpEvent.find({ user_id: userId, at: during }, { kind: 1, day: 1, anime_id: 1, is_movie: 1, ref: 1 }).lean(),
    TriviaRound.aggregate<{ right: number; perfect: number; dailies: number; survival: number }>([
      { $match: mine },
      {
        $group: {
          _id: null,
          right: { $sum: '$correct' },
          perfect: { $sum: { $cond: [{ $eq: ['$correct', { $size: '$questions' }] }, 1, 0] } },
          dailies: { $sum: { $cond: [{ $eq: ['$mode', 'DAILY'] }, 1, 0] } },
          survival: { $max: { $cond: [{ $eq: ['$mode', 'SURVIVAL'] }, '$correct', 0] } },
        },
      },
    ]),
    TriviaRound.countDocuments({ ...mine, duel_id: null, ...WON }),
    Duel.countDocuments({ winner_id: userId, finished_at: during }),
  ]);
  const episodes = events.filter((e) => e.kind === 'EPISODE');
  const series = [...new Set(episodes.filter((e) => !e.is_movie).map((e) => e.anime_id))];
  const before = series.length ? await XpEvent.distinct('anime_id', { user_id: userId, kind: 'EPISODE', anime_id: { $in: series }, at: { $lt: start } }) : [];
  return {
    episodes: episodes.length,
    movies: episodes.filter((e) => e.is_movie).length,
    newSeries: series.length - before.length,
    series: series.length,
    rounds: events.filter((e) => e.kind === 'TRIVIA').length,
    triviaWins,
    right: rounds?.right ?? 0,
    perfect: rounds?.perfect ?? 0,
    dailies: rounds?.dailies ?? 0,
    survival: rounds?.survival ?? 0,
    duels: events.filter((e) => e.kind === 'DUEL').length,
    duelWins,
    activeDays: new Set(events.filter((e) => PLAYED.includes(e.kind)).map((e) => e.day)).size,
    quests: events.filter((e) => e.kind === 'QUEST' && !/-bonus@/.test(e.ref)).length,
  };
}

export async function quests(userId: string, now = new Date()) {
  const [day, week, season] = [dayOf(now), weekOf(now), seasonOf(now)];
  const [today, thisWeek, thisSeason, claims, player] = await Promise.all([
    measure(userId, day),
    measure(userId, week),
    measure(userId, season),
    XpEvent.find({ user_id: userId, kind: { $in: ['QUEST', 'SEASON'] }, at: { $gte: season.start < week.start ? season.start : week.start } }, { ref: 1 }).lean(),
    ArenaPlayer.findOne({ user_id: userId }, { swapped: 1 }).lean(),
  ]);
  const claimed = new Set(claims.map((c) => c.ref));
  const swapped = swapOf(player?.swapped, day.key);
  const list = (qs: Quest[], done: Record<Metric, number>, key: string) =>
    qs.map((q) => ({ id: q.id, target: q.target, xp: q.xp, value: Math.min(done[q.metric], q.target), claimed: claimed.has(`${q.id}@${key}`) }));
  const bonus = (which: 'daily' | 'weekly', items: { claimed: boolean }[], key: string) => ({
    id: `${which}-bonus`,
    target: items.length,
    xp: BONUS[which],
    value: items.filter((q) => q.claimed).length,
    claimed: claimed.has(`${which}-bonus@${key}`),
  });
  const daily = list(dailyFor(userId, day.key, swapped), today, day.key);
  const weekly = list(weeklyFor(week.key), thisWeek, week.key);
  const tasks = SEASON_TASKS.map((t) => ({ id: t.id, target: t.target, value: Math.min(thisSeason[t.metric], t.target) }));
  return {
    daily: { endsAt: day.end, canSwap: swapped === null, items: daily, bonus: bonus('daily', daily, day.key) },
    weekly: { endsAt: week.end, items: weekly, bonus: bonus('weekly', weekly, week.key) },
    season: { id: 'season', name: season.name, badge: SEASON_BADGES[season.name], startsAt: season.start, endsAt: season.end, xp: SEASON_XP, tasks, claimed: claimed.has(season.key) },
  };
}

type Goals = Awaited<ReturnType<typeof quests>>;
const done = (q: { value: number; target: number }) => q.value >= q.target;
/** Pays one reward out if it is finished; paying twice does nothing. */
async function pay(userId: string, all: Goals, id: string, now: Date) {
  if (id === 'season') {
    if (!all.season.tasks.every(done)) return null;
    await award(userId, 'SEASON', seasonOf(now).key, SEASON_XP, now);
    return SEASON_XP;
  }
  const daily = [...all.daily.items, all.daily.bonus].find((q) => q.id === id);
  const q = daily ?? [...all.weekly.items, all.weekly.bonus].find((x) => x.id === id);
  if (!q) throw notFound('Quest');
  if (!done(q)) return null;
  await award(userId, 'QUEST', `${id}@${(daily ? dayOf(now) : weekOf(now)).key}`, q.xp, now);
  return q.xp;
}

export async function claim(userId: string, id: string) {
  const now = new Date();
  const xp = await pay(userId, await quests(userId, now), id, now);
  if (xp === null) throw new AppError('CONFLICT', 'This quest is not finished yet.', { details: { reason: 'NOT_FINISHED' } });
  return { xp };
}

/** Everything that is ready, then the bonuses that opens. */
export async function claimAll(userId: string) {
  const now = new Date();
  let xp = 0;
  let count = 0;
  const collect = async (pickFrom: (all: Goals) => { id: string; value: number; target: number; claimed: boolean }[]) => {
    const all = await quests(userId, now);
    for (const q of pickFrom(all)) {
      if (q.claimed || !done(q)) continue;
      xp += (await pay(userId, all, q.id, now)) ?? 0;
      count++;
    }
    return all;
  };
  const { season } = await collect((all) => [...all.daily.items, ...all.weekly.items]);
  await collect((all) => [all.daily.bonus, all.weekly.bonus]);
  if (!season.claimed) {
    const got = await pay(userId, await quests(userId, now), 'season', now);
    if (got) (xp += got), count++;
  }
  return { xp, count };
}

/** Changes one of today's unfinished quests for the next one on its list: once a day. */
export async function swapQuest(userId: string, id: string) {
  const now = new Date();
  const { key } = dayOf(now);
  const { daily } = await quests(userId, now);
  const slot = daily.items.findIndex((q) => q.id === id);
  if (slot < 0) throw notFound('Quest');
  if (!daily.canSwap) throw new AppError('CONFLICT', 'You already swapped a quest today.', { details: { reason: 'SWAPPED' } });
  if (daily.items[slot]!.claimed || done(daily.items[slot]!)) throw new AppError('CONFLICT', 'This quest is already finished.', { details: { reason: 'QUEST_DONE' } });
  await ArenaPlayer.updateOne({ user_id: userId }, { $setOnInsert: { user_id: userId } }, { upsert: true });
  // Two at the same moment: only the first one counts.
  await ArenaPlayer.updateOne({ user_id: userId, swapped: { $not: new RegExp(`^${key}:`) } }, { $set: { swapped: `${key}:${slot}` } });
}
