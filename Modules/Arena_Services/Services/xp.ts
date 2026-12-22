// Giving XP: only from what the server recorded, once per thing.
import { Anime, AnimeEpisode } from '../../Anime_Services/Models';
import { WatchingHistory } from '../../Progress_Services/Models';
import { ArenaPlayer, XpEvent, type IXpEvent, type XpKind } from '../Models';
import { dayKey } from './time';

export const XP = {
  episode: 10,
  movie: 30,
  /** A right answer in a classic round, by level. */
  byLevel: { easy: 4, normal: 5, hard: 7 },
  triviaCorrect: 5,
  triviaPerfect: 10,
  dailyCorrect: 8,
  dailyPerfect: 15,
  survivalCorrect: 2,
  survivalMost: 40,
  duelWin: 30,
  duelDraw: 15,
  duelLoss: 5,
} as const;
/** `rounds`: classic and survival together. Past these, things still count for quests and records but give no XP that day. */
export const DAILY = { episodes: 24, rounds: 5, duels: 5 } as const;

/** Part of an episode that must really have played (2× speed and skipped credits are fine). */
const REAL_SHARE = 0.4;
const DEFAULT_MINUTES = { movie: 80, episode: 20 };

const duplicate = (e: unknown) => (e as { code?: number }).code === 11000;

/** Writes the event unless it is already there. */
export async function award(userId: string, kind: XpKind, ref: string, xp: number, at = new Date(), extra: Partial<Pick<IXpEvent, 'anime_id' | 'is_movie' | 'other_id'>> = {}) {
  try {
    await XpEvent.create({ user_id: userId, kind, ref, xp, at, day: dayKey(at), ...extra });
  } catch (e) {
    if (duplicate(e)) return false;
    throw e;
  }
  await retotal(userId);
  return true;
}

/** Adds up again rather than adding on, so the total can never drift from the events. */
async function retotal(userId: string) {
  const [sum] = await XpEvent.aggregate<{ xp: number }>([{ $match: { user_id: userId } }, { $group: { _id: null, xp: { $sum: '$xp' } } }]);
  const save = () => ArenaPlayer.updateOne({ user_id: userId }, { $set: { xp: sum?.xp ?? 0 } }, { upsert: true });
  await save().catch((e) => (duplicate(e) ? save() : Promise.reject(e)));
}

/**
 * Finished episodes become XP, each once. "Finished" is what the player says, so
 * the time spent is checked too: the smaller of the seconds played and the time
 * that passed on the server's clock must cover a fair part of the episode.
 */
export async function syncWatching(userId: string, episodeId?: string) {
  const rows = await WatchingHistory.aggregate<{ _id: string; anime_id: string; done: Date; seconds: number; duration: number }>([
    { $match: { user_id: userId, ...(episodeId ? { episode_id: episodeId } : {}) } },
    { $addFields: { until: { $max: ['$completed_at', '$client_updated_at', '$started_at'] } } },
    {
      $group: {
        _id: '$episode_id',
        anime_id: { $first: '$anime_id' },
        done: { $min: '$completed_at' },
        seconds: { $sum: { $min: ['$watched_seconds', { $divide: [{ $subtract: ['$until', '$started_at'] }, 1000] }] } },
        duration: { $max: '$duration_seconds' },
      },
    },
    { $match: { done: { $ne: null } } },
    { $sort: { done: 1 } },
  ]);
  if (!rows.length) return 0;
  const had = new Set((await XpEvent.find({ user_id: userId, kind: 'EPISODE', ref: { $in: rows.map((r) => r._id) } }, { ref: 1 }).lean()).map((e) => e.ref));
  const fresh = rows.filter((r) => !had.has(r._id));
  if (!fresh.length) return 0;
  const [episodes, titles] = await Promise.all([
    AnimeEpisode.find({ _id: { $in: fresh.map((r) => r._id) } }, { duration_seconds: 1 }).lean(),
    Anime.find({ _id: { $in: fresh.map((r) => r.anime_id) } }, { format: 1, episode_duration_minutes: 1 }).lean(),
  ]);
  const length = new Map(episodes.map((e) => [e._id, e.duration_seconds]));
  const title = new Map(titles.map((a) => [a._id, a]));
  let added = 0;
  for (const r of fresh) {
    const anime = title.get(r.anime_id);
    if (!anime || !length.has(r._id)) continue; // taken out of the catalogue
    const movie = anime.format === 'MOVIE';
    const known = length.get(r._id) || (anime.episode_duration_minutes ?? 0) * 60;
    // With no length in the catalogue, the player's own number is only believed down to a point.
    const need = known ? known * REAL_SHARE : Math.max(120, (r.duration || DEFAULT_MINUTES[movie ? 'movie' : 'episode'] * 60) * REAL_SHARE);
    if (r.seconds < need) continue;
    const today = await XpEvent.countDocuments({ user_id: userId, kind: 'EPISODE', day: dayKey(r.done), xp: { $gt: 0 } });
    const xp = today >= DAILY.episodes ? 0 : movie ? XP.movie : XP.episode;
    if (await award(userId, 'EPISODE', r._id, xp, r.done, { anime_id: r.anime_id, is_movie: movie })) added++;
  }
  return added;
}

/** People who watched before the Arena counted it get their XP. Runs at start-up; does nothing once they have a player. */
export async function backfillArena() {
  const watchers = (await WatchingHistory.distinct('user_id', { completed_at: { $ne: null } })) as string[];
  const known = new Set((await ArenaPlayer.find({ user_id: { $in: watchers } }, { user_id: 1 }).lean()).map((p) => p.user_id));
  for (const id of watchers) {
    if (known.has(id)) continue;
    await syncWatching(id);
    await retotal(id);
  }
}
