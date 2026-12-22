// Watching progress: per-episode resume points (watching_history) and the
// per-title position (watching_progress). Server-side conflict rule: an update
// stamped older than what the server already applied for that viewing is ignored.
import { notFound } from '../../../common/errors';
import { publicMediaUrl } from '../../Media_Services/Services/storage';
import { Anime, AnimeEpisode, AnimeSeason } from '../../Anime_Services/Models';
import { syncWatching } from '../../Arena_Services/Services/xp';
import { WatchingHistory, WatchingProgress } from '../Models';

/** A viewing continues if touched within this window; otherwise a new history row starts. */
const VIEWING_GAP_MS = 6 * 3600 * 1000;
/** Max seconds credited between two heartbeats (seeking forward is not watching). */
const MAX_CREDIT_SECONDS = 120;
const COMPLETE_AT = 0.9;

export interface ProgressInput {
  userId: string;
  episodeId: string;
  positionSeconds: number;
  durationSeconds?: number;
  clientUpdatedAt?: Date;
}

/** A finished episode gives XP. Never holds up or fails the progress update; the Arena page catches up anyway. */
function countInArena(userId: string, episodeId: string) {
  syncWatching(userId, episodeId).catch((e) => console.warn(`[arena] XP not counted yet: ${(e as Error).message}`));
}

async function episodeOr404(episodeId: string) {
  const ep = await AnimeEpisode.findOne({ _id: episodeId, is_published: true }).lean();
  if (!ep) throw notFound('Episode');
  return ep;
}

function isComplete(position: number, duration: number, outroStart: number | null) {
  if (duration <= 0) return false;
  return position >= duration * COMPLETE_AT || (outroStart != null && outroStart > 0 && position >= outroStart);
}

export async function updateProgress(input: ProgressInput) {
  const ep = await episodeOr404(input.episodeId);
  const now = new Date();
  const duration = Math.max(0, Math.round(input.durationSeconds ?? ep.duration_seconds ?? 0));
  const position = Math.max(0, Math.min(Math.round(input.positionSeconds), duration || Number.MAX_SAFE_INTEGER));
  const clientAt = input.clientUpdatedAt && input.clientUpdatedAt.getTime() <= now.getTime() + 60_000 ? input.clientUpdatedAt : now;

  let row = await WatchingHistory.findOne({ user_id: input.userId, episode_id: ep._id }).sort({ started_at: -1 });
  const lastTouch = row ? (row.client_updated_at ?? row.created_at).getTime() : 0;
  if (!row || (row.completed_at && now.getTime() - lastTouch > 60_000) || now.getTime() - lastTouch > VIEWING_GAP_MS) {
    row = new WatchingHistory({ user_id: input.userId, anime_id: ep.anime_id, episode_id: ep._id, started_at: now });
  } else if (row.client_updated_at && clientAt < row.client_updated_at) {
    return { applied: false, reason: 'STALE_UPDATE', progress: await animeProgress(input.userId, ep.anime_id) };
  }
  const delta = position - row.last_position_seconds;
  if (delta > 0 && delta <= MAX_CREDIT_SECONDS) row.watched_seconds += delta;
  row.last_position_seconds = position;
  row.duration_seconds = duration;
  row.completion_percentage = duration ? Math.min(100, Math.round((position / duration) * 10000) / 100) : 0;
  row.client_updated_at = clientAt;
  if (!row.completed_at && isComplete(position, duration, ep.outro_start_seconds)) row.completed_at = now;
  await row.save();
  await touchTitle(input.userId, ep.anime_id, ep._id, position, duration, row.completion_percentage, !!row.completed_at);
  if (row.completed_at) countInArena(input.userId, ep._id);
  return { applied: true, completed: !!row.completed_at, progress: await animeProgress(input.userId, ep.anime_id) };
}

export async function markWatched(userId: string, episodeId: string) {
  const ep = await episodeOr404(episodeId);
  const duration = ep.duration_seconds ?? 0;
  await updateProgress({ userId, episodeId, positionSeconds: duration, durationSeconds: duration });
  // Short or unknown durations: force completion of the latest viewing.
  const row = await WatchingHistory.findOne({ user_id: userId, episode_id: ep._id }).sort({ started_at: -1 });
  if (row && !row.completed_at) {
    row.completed_at = new Date();
    row.completion_percentage = 100;
    await row.save();
  }
  await touchTitle(userId, ep.anime_id, ep._id, duration, duration, 100, true);
  countInArena(userId, ep._id);
  return { applied: true, completed: true, progress: await animeProgress(userId, ep.anime_id) };
}

async function orderedEpisodes(animeId: string) {
  const seasons = await AnimeSeason.find({ anime_id: animeId }, { season_number: 1 }).lean();
  const order = new Map(seasons.map((s) => [s._id, s.season_number]));
  const eps = await AnimeEpisode.find({ anime_id: animeId, is_published: true }, { _id: 1, anime_season_id: 1, episode_number: 1 }).lean();
  return eps.sort((a, b) => (order.get(a.anime_season_id) ?? 0) - (order.get(b.anime_season_id) ?? 0) || a.episode_number - b.episode_number);
}

async function touchTitle(userId: string, animeId: string, episodeId: string, position: number, duration: number, pct: number, completed: boolean) {
  const eps = await orderedEpisodes(animeId);
  const isLast = eps.length > 0 && eps[eps.length - 1]!._id === episodeId;
  const set: Record<string, unknown> = { episode_id: episodeId, position_seconds: position, duration_seconds: duration, completion_percentage: pct, last_watched_at: new Date() };
  if (completed && isLast) set.completed_at = new Date();
  await WatchingProgress.updateOne({ user_id: userId, anime_id: animeId }, { $set: set }, { upsert: true });
}

/** Resume point for one episode (0 when finished or never started). */
export async function resumePoint(userId: string, episodeId: string) {
  const row = await WatchingHistory.findOne({ user_id: userId, episode_id: episodeId }).sort({ started_at: -1 }).lean();
  if (!row) return { positionSeconds: 0, completed: false };
  return { positionSeconds: row.completed_at ? 0 : row.last_position_seconds, completed: !!row.completed_at };
}

/** Title progress plus the latest state of every episode watched. */
export async function animeProgress(userId: string, animeId: string) {
  const [title, rows] = await Promise.all([
    WatchingProgress.findOne({ user_id: userId, anime_id: animeId }).lean(),
    WatchingHistory.aggregate<{ _id: string; last_position_seconds: number; duration_seconds: number; completion_percentage: number; completed: boolean; last: Date }>([
      { $match: { user_id: userId, anime_id: animeId } },
      { $sort: { started_at: -1 } },
      {
        $group: {
          _id: '$episode_id',
          last_position_seconds: { $first: '$last_position_seconds' },
          duration_seconds: { $first: '$duration_seconds' },
          completion_percentage: { $first: '$completion_percentage' },
          completed: { $max: { $cond: [{ $ne: ['$completed_at', null] }, true, false] } },
          last: { $first: '$client_updated_at' },
        },
      },
    ]),
  ]);
  return {
    animeId,
    current: title
      ? { episodeId: title.episode_id, positionSeconds: title.position_seconds, durationSeconds: title.duration_seconds, completionPercentage: title.completion_percentage, lastWatchedAt: title.last_watched_at, completedAt: title.completed_at }
      : null,
    episodes: rows.map((r) => ({
      episodeId: r._id,
      positionSeconds: r.last_position_seconds,
      durationSeconds: r.duration_seconds,
      completionPercentage: r.completion_percentage,
      completed: r.completed,
      lastWatchedAt: r.last,
    })),
  };
}

/** "Continue watching": titles in progress, newest first. */
export async function continueWatching(userId: string, limit = 20) {
  const rows = await WatchingProgress.find({ user_id: userId, completed_at: null }).sort({ last_watched_at: -1 }).limit(limit).lean();
  const [animes, episodes] = await Promise.all([
    Anime.find({ _id: { $in: rows.map((r) => r.anime_id) }, is_published: true }, { title: 1 }).lean(),
    AnimeEpisode.find({ _id: { $in: rows.map((r) => r.episode_id).filter(Boolean) } }, { episode_number: 1, title: 1 }).lean(),
  ]);
  const a = new Map(animes.map((x) => [x._id, x]));
  const e = new Map(episodes.map((x) => [x._id, x]));
  return rows
    .filter((r) => a.has(r.anime_id))
    .map((r) => ({
      animeId: r.anime_id,
      animeTitle: a.get(r.anime_id)!.title,
      episodeId: r.episode_id,
      episodeNumber: r.episode_id ? (e.get(r.episode_id)?.episode_number ?? null) : null,
      positionSeconds: r.position_seconds,
      durationSeconds: r.duration_seconds,
      completionPercentage: r.completion_percentage,
      lastWatchedAt: r.last_watched_at,
    }));
}

/**
 * History: the episodes watched lately, newest first (finished ones too), one
 * entry per episode with its latest viewing.
 */
export async function watchHistory(userId: string, apiBase: string, limit = 60) {
  const rows = await WatchingHistory.aggregate<{ _id: string; anime_id: string; at: Date; position: number; duration: number; pct: number; completed: boolean }>([
    { $match: { user_id: userId } },
    { $addFields: { at: { $ifNull: ['$client_updated_at', '$created_at'] } } },
    { $sort: { at: -1 } },
    {
      $group: {
        _id: '$episode_id',
        anime_id: { $first: '$anime_id' },
        at: { $first: '$at' },
        position: { $first: '$last_position_seconds' },
        duration: { $first: '$duration_seconds' },
        pct: { $first: '$completion_percentage' },
        completed: { $max: { $cond: [{ $ne: ['$completed_at', null] }, true, false] } },
      },
    },
    { $sort: { at: -1 } },
    { $limit: limit },
  ]);
  const [animes, episodes] = await Promise.all([
    Anime.find({ _id: { $in: [...new Set(rows.map((r) => r.anime_id))] }, is_published: true }, { title: 1, cover_media_id: 1 }).lean(),
    AnimeEpisode.find({ _id: { $in: rows.map((r) => r._id) }, is_published: true }, { episode_number: 1, title: 1 }).lean(),
  ]);
  const a = new Map(animes.map((x) => [x._id, x]));
  const e = new Map(episodes.map((x) => [x._id, x]));
  const covers = new Map(await Promise.all(animes.map(async (x) => [x._id, await publicMediaUrl(x.cover_media_id, apiBase)] as const)));
  return rows
    .filter((r) => a.has(r.anime_id) && e.has(r._id))
    .map((r) => ({
      animeId: r.anime_id,
      animeTitle: a.get(r.anime_id)!.title,
      coverUrl: covers.get(r.anime_id) ?? null,
      episodeId: r._id,
      episodeNumber: e.get(r._id)!.episode_number,
      episodeTitle: e.get(r._id)!.title ?? null,
      positionSeconds: r.position,
      durationSeconds: r.duration,
      completionPercentage: r.completed ? 100 : r.pct,
      completed: r.completed,
      watchedAt: r.at,
    }));
}

export { orderedEpisodes };
