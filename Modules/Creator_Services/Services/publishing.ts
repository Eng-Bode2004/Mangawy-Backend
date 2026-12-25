// The one rule for what viewers see of a creator's work. Everything that can
// change the answer (a review, a finished video, a premiere's time, a pause, a
// suspension) calls syncTitle, which writes `is_published` on the title and
// its episodes. Nothing else publishes a creator's title.
import { Anime, AnimeEpisode } from '../../Anime_Services/Models';
import { WatchingHistory } from '../../Progress_Services/Models';
import { accessOf } from '../../Identity_Services/Services/rbac';
import { Creator, CreatorEpisode, CreatorTitle, type ICreatorEpisode } from '../Models';

async function clearCaches() {
  const { clearStreamingCaches } = await import('../../Content_Access_Services/Services/engine');
  const { clearHomeCache } = await import('../../Anime_Services/Services/home');
  clearStreamingCaches();
  clearHomeCache();
}

const due = (e: Pick<ICreatorEpisode, 'publish_at'>, now: Date) => !e.publish_at || e.publish_at <= now;

/** Shows or hides a creator's title and episodes. False when the title is not a creator's. */
export async function syncTitle(animeId: string, now = new Date()): Promise<boolean> {
  const title = await CreatorTitle.findOne({ anime_id: animeId }).lean();
  if (!title) return false;
  const { readyEpisodeIds } = await import('../../Integrations_Services/Services/catalogSync');
  const [creator, rows, episodes, anime] = await Promise.all([
    Creator.findById(title.creator_id, { status: 1 }).lean(),
    CreatorEpisode.find({ anime_id: animeId }).lean(),
    AnimeEpisode.find({ anime_id: animeId }, { episode_number: 1 }).lean(),
    Anime.findById(animeId, { season_year: 1 }).lean(),
  ]);
  if (!anime) return true;
  const ready = await readyEpisodeIds(rows.map((r) => r.episode_id));
  const open = creator?.status === 'approved' && title.status === 'approved' && !title.paused;
  const live = open ? rows.filter((r) => r.status === 'approved' && ready.has(r.episode_id) && due(r, now)) : [];
  const upcoming = open ? rows.filter((r) => r.status === 'approved' && !due(r, now)).sort((a, b) => a.publish_at!.getTime() - b.publish_at!.getTime()) : [];
  const liveIds = live.map((r) => r.episode_id);
  const numberOf = new Map(episodes.map((e) => [e._id, e.episode_number]));

  await AnimeEpisode.updateMany({ anime_id: animeId, _id: { $nin: liveIds }, is_published: true }, { is_published: false });
  await AnimeEpisode.updateMany({ _id: { $in: liveIds }, is_published: false }, { is_published: true });
  await AnimeEpisode.updateMany({ _id: { $in: liveIds }, air_date: null }, { air_date: now });
  await CreatorEpisode.updateMany({ anime_id: animeId, episode_id: { $nin: liveIds }, live: true }, { live: false });
  const fresh = live.filter((r) => !r.first_live_at).map((r) => r.episode_id);
  await CreatorEpisode.updateMany({ episode_id: { $in: liveIds }, live: false }, { live: true });
  if (fresh.length) await CreatorEpisode.updateMany({ episode_id: { $in: fresh } }, { first_live_at: now });

  // A title with only a premiere ahead is listed too, with its countdown.
  const listed = live.length > 0 || upcoming.length > 0;
  const next = upcoming[0];
  await Anime.updateOne(
    { _id: animeId },
    {
      is_published: listed,
      episode_count: rows.length,
      next_episode_number: next ? (numberOf.get(next.episode_id) ?? null) : null,
      next_episode_at: next?.publish_at ?? null,
      ...(listed && !anime.season_year ? { season_year: now.getUTCFullYear(), start_date: now } : {}),
    },
  );
  await CreatorTitle.updateOne({ _id: title._id }, { live: listed, ...(listed && !title.first_live_at ? { first_live_at: now } : {}), ...(fresh.length || (listed && !title.last_episode_at) ? { last_episode_at: now } : {}) });
  await clearCaches();
  return true;
}

export async function syncCreator(creatorId: string) {
  for (const t of await CreatorTitle.find({ creator_id: creatorId }, { anime_id: 1 }).lean()) await syncTitle(t.anime_id);
}

/** Premieres whose time has come. */
export async function publishDue(now = new Date()) {
  const ids = (await CreatorEpisode.distinct('anime_id', { status: 'approved', live: false, publish_at: { $ne: null, $lte: now } })) as string[];
  // Hidden titles stay in this list; syncing them again changes nothing.
  for (const id of ids) await syncTitle(id, now);
  return ids.length;
}

/** Where creators' titles stand in lists ordered by popularity: people who watched and liked. */
export async function refreshPopularity() {
  for (const t of await CreatorTitle.find({ live: true }, { anime_id: 1, like_count: 1 }).lean()) {
    const viewers = ((await WatchingHistory.distinct('user_id', { anime_id: t.anime_id })) as string[]).length;
    await Anime.updateOne({ _id: t.anime_id }, { popularity_score: viewers * 10 + t.like_count * 15 });
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
/** Checks premieres every 30 seconds and popularity every half hour. */
export function startCreatorClock() {
  if (timer) return;
  let ticks = 0;
  timer = setInterval(() => {
    void (async () => {
      await publishDue();
      if (ticks++ % 60 === 0) await refreshPopularity();
    })().catch((e) => console.error('[creators] could not publish what is due', e));
  }, 30_000);
  timer.unref?.();
}

/** May this person watch the title before it is public? Its creator, and people who review creators. */
export async function mayPreview(userId: string, animeId: string) {
  const title = await CreatorTitle.findOne({ anime_id: animeId }, { creator_id: 1 }).lean();
  if (!title) return false;
  if (await Creator.exists({ _id: title.creator_id, owner_id: userId })) return true;
  return (await accessOf(userId)).permissions.includes('creators:review');
}
