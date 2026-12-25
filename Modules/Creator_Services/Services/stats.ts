// Numbers for the studio and the admin's Creators page. A view is one viewing
// of an episode; the creator's own viewings are left out.
import { notFound } from '../../../common/errors';
import { Anime, AnimeEpisode } from '../../Anime_Services/Models';
import { StreamingSession } from '../../Content_Access_Services/Models';
import { User } from '../../Identity_Services/Models';
import { uploadRightsStatus } from '../../Media_Services/Services/uploads/service';
import { WatchingHistory } from '../../Progress_Services/Models';
import { CREATOR_STATUSES, Creator, CreatorFollow, CreatorTitle, type CreatorStatus, type ICreator, type ICreatorTitle } from '../Models';
import { creatorDto } from './profile';
import { quotaOf, storageUsed, studioTitles, titleDetails } from './studio';

const DAY = 86_400_000;
const TZ = 'Africa/Cairo';
const cairoDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const dayOf = (field: string) => ({ $dateToString: { format: '%Y-%m-%d', date: field, timezone: TZ } });

/** Creators grow through levels: followers, hours watched and likes count. */
export const LEVELS = [
  { key: 'rookie', from: 0 },
  { key: 'rising', from: 100 },
  { key: 'star', from: 1_000 },
  { key: 'elite', from: 10_000 },
  { key: 'legend', from: 100_000 },
] as const;
export function levelOf(followers: number, watchHours: number, likes: number) {
  const score = Math.round(followers * 10 + watchHours * 5 + likes * 3);
  const i = LEVELS.findLastIndex((l) => score >= l.from);
  const next = LEVELS[i + 1];
  return { key: LEVELS[i]!.key, number: i + 1, score, next: next ? { key: next.key, at: next.from } : null, progress: next ? (score - LEVELS[i]!.from) / (next.from - LEVELS[i]!.from) : 1 };
}

export async function overview(c: ICreator, days: number) {
  const titles = await CreatorTitle.find({ creator_id: c._id }).lean<ICreatorTitle[]>();
  const ids = titles.map((t) => t.anime_id);
  const today = Date.parse(`${cairoDay(new Date())}T00:00:00Z`);
  const dates = Array.from({ length: days }, (_, i) => new Date(today - (days - 1 - i) * DAY).toISOString().slice(0, 10));
  const from = new Date(Date.parse(`${dates[0]}T00:00:00Z`) - DAY);
  const mine = { anime_id: { $in: ids }, user_id: { $ne: c.owner_id } };
  const inPeriod = { ...mine, started_at: { $gte: from }, $expr: { $in: [dayOf('$started_at'), dates] } };
  const before = { ...mine, started_at: { $gte: new Date(from.getTime() - days * DAY), $lt: from } };
  const episodeIds = (await AnimeEpisode.distinct('_id', { anime_id: { $in: ids } })) as string[];

  const [daily, follows, previous, all, viewers, topTitles, topEpisodes, buckets, hours, watching, used] = await Promise.all([
    WatchingHistory.aggregate<{ _id: string; views: number; seconds: number }>([{ $match: inPeriod }, { $group: { _id: dayOf('$started_at'), views: { $sum: 1 }, seconds: { $sum: '$watched_seconds' } } }]),
    CreatorFollow.aggregate<{ _id: string; n: number }>([{ $match: { creator_id: c._id, created_at: { $gte: from } } }, { $group: { _id: dayOf('$created_at'), n: { $sum: 1 } } }]),
    WatchingHistory.aggregate<{ views: number; seconds: number }>([{ $match: before }, { $group: { _id: null, views: { $sum: 1 }, seconds: { $sum: '$watched_seconds' } } }]),
    WatchingHistory.aggregate<{ views: number; seconds: number }>([{ $match: mine }, { $group: { _id: null, views: { $sum: 1 }, seconds: { $sum: '$watched_seconds' } } }]),
    WatchingHistory.distinct('user_id', inPeriod).then((l) => (l as string[]).length),
    WatchingHistory.aggregate<{ _id: string; views: number; seconds: number; completion: number }>([{ $match: inPeriod }, { $group: { _id: '$anime_id', views: { $sum: 1 }, seconds: { $sum: '$watched_seconds' }, completion: { $avg: '$completion_percentage' } } }, { $sort: { views: -1, _id: 1 } }, { $limit: 8 }]),
    WatchingHistory.aggregate<{ _id: string; anime: string; views: number; completion: number }>([{ $match: inPeriod }, { $group: { _id: '$episode_id', anime: { $first: '$anime_id' }, views: { $sum: 1 }, completion: { $avg: '$completion_percentage' } } }, { $sort: { views: -1, _id: 1 } }, { $limit: 8 }]),
    WatchingHistory.aggregate<{ _id: number; n: number }>([{ $match: inPeriod }, { $group: { _id: { $min: [10, { $floor: { $divide: ['$completion_percentage', 10] } }] }, n: { $sum: 1 } } }]),
    WatchingHistory.aggregate<{ _id: { d: number; h: number }; n: number }>([{ $match: { ...mine, started_at: { $gte: new Date(Date.now() - 90 * DAY) } } }, { $group: { _id: { d: { $dayOfWeek: { date: '$started_at', timezone: TZ } }, h: { $hour: { date: '$started_at', timezone: TZ } } }, n: { $sum: 1 } } }]),
    StreamingSession.countDocuments({ episode_id: { $in: episodeIds }, status: 'ACTIVE', expires_at: { $gt: new Date() }, user_id: { $ne: c.owner_id } }),
    storageUsed(c._id),
  ]);
  const names = new Map((await Anime.find({ _id: { $in: ids } }, { title: 1 }).lean()).map((a) => [a._id, a.title]));
  const numbers = new Map((await AnimeEpisode.find({ _id: { $in: topEpisodes.map((e) => e._id) } }, { episode_number: 1, title: 1 }).lean()).map((e) => [e._id, e]));
  const views = daily.reduce((n, d) => n + d.views, 0);
  const seconds = daily.reduce((n, d) => n + d.seconds, 0);
  const likes = titles.reduce((n, t) => n + t.like_count, 0);
  const counted = buckets.reduce((n, b) => n + b.n, 0);
  return {
    days,
    now: { watching },
    period: { views, viewers, watchHours: seconds / 3600, newFollowers: follows.filter((f) => dates.includes(f._id)).reduce((n, f) => n + f.n, 0) },
    previous: { views: previous[0]?.views ?? 0, watchHours: (previous[0]?.seconds ?? 0) / 3600 },
    allTime: { views: all[0]?.views ?? 0, watchHours: (all[0]?.seconds ?? 0) / 3600, followers: c.follower_count, likes, comments: titles.reduce((n, t) => n + t.comment_count, 0), titles: titles.length, liveTitles: titles.filter((t) => t.live).length },
    level: levelOf(c.follower_count, (all[0]?.seconds ?? 0) / 3600, likes),
    series: dates.map((date) => {
      const d = daily.find((x) => x._id === date);
      return { date, views: d?.views ?? 0, watchHours: (d?.seconds ?? 0) / 3600, followers: follows.find((x) => x._id === date)?.n ?? 0 };
    }),
    /** Share of viewings that got at least this far. Empty until somebody watched. */
    retention: counted ? Array.from({ length: 11 }, (_, i) => ({ at: i * 10, share: buckets.filter((b) => b._id >= i).reduce((n, b) => n + b.n, 0) / counted })) : [],
    /** Viewings by weekday (0 = Sunday) and hour in Egypt, over 90 days: when the audience is there. */
    hours: hours.map((h) => ({ day: h._id.d - 1, hour: h._id.h, views: h.n })),
    topTitles: topTitles.map((t) => ({ id: t._id, title: names.get(t._id) ?? '', views: t.views, watchHours: t.seconds / 3600, completion: t.completion })),
    topEpisodes: topEpisodes.map((e) => ({ id: e._id, titleId: e.anime, title: names.get(e.anime) ?? '', number: numbers.get(e._id)?.episode_number ?? 0, name: numbers.get(e._id)?.title ?? null, views: e.views, completion: e.completion })),
    storage: { usedBytes: used, quotaBytes: quotaOf(c) },
  };
}

// ── Admin ────────────────────────────────────────────────────────────────

async function owners(ids: string[]) {
  return new Map((await User.find({ _id: { $in: ids } }, { username: 1, email: 1, account_status: 1 }).lean()).map((u) => [u._id, { id: u._id, username: u.username as string, email: (u.email ?? null) as string | null, accountStatus: u.account_status as string }]));
}

export async function adminStats() {
  const [byStatus, titles, live, review, followers, rights] = await Promise.all([
    Creator.aggregate<{ _id: CreatorStatus; n: number }>([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    CreatorTitle.countDocuments(),
    CreatorTitle.countDocuments({ live: true }),
    waitingTitleIds().then((l) => l.length),
    CreatorFollow.countDocuments(),
    uploadRightsStatus(),
  ]);
  const ids = (await CreatorTitle.distinct('anime_id')) as string[];
  const [watch] = await WatchingHistory.aggregate<{ views: number; seconds: number }>([{ $match: { anime_id: { $in: ids } } }, { $group: { _id: null, views: { $sum: 1 }, seconds: { $sum: '$watched_seconds' } } }]);
  return {
    creators: Object.fromEntries(CREATOR_STATUSES.map((s) => [s, byStatus.find((x) => x._id === s)?.n ?? 0])) as Record<CreatorStatus, number>,
    titles,
    liveTitles: live,
    waitingTitles: review,
    followers,
    views: watch?.views ?? 0,
    watchHours: (watch?.seconds ?? 0) / 3600,
    /** Uploaded videos only play once an admin confirmed the streaming rights. */
    uploadsActive: rights.active,
  };
}

export async function listForAdmin(q: { status?: CreatorStatus; search?: string; page: number; limit: number }, base: string) {
  const filter: Record<string, unknown> = q.status ? { status: q.status } : {};
  if (q.search) {
    const rx = new RegExp(q.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const users = await User.find({ $or: [{ username: rx }, { email: rx }] }, { _id: 1 }).limit(200).lean();
    filter.$or = [{ name: rx }, { handle: rx }, { owner_id: { $in: users.map((u) => u._id) } }];
  }
  const [total, rows] = await Promise.all([Creator.countDocuments(filter), Creator.find(filter).sort({ submitted_at: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean<ICreator[]>()]);
  const who = await owners(rows.map((r) => r.owner_id));
  const counts = new Map((await CreatorTitle.aggregate<{ _id: string; n: number; live: number }>([{ $match: { creator_id: { $in: rows.map((r) => r._id) } } }, { $group: { _id: '$creator_id', n: { $sum: 1 }, live: { $sum: { $cond: ['$live', 1, 0] } } } }])).map((x) => [x._id, x]));
  return { items: rows.map((c) => ({ ...creatorDto(c, base), owner: who.get(c.owner_id) ?? null, titles: counts.get(c._id)?.n ?? 0, liveTitles: counts.get(c._id)?.live ?? 0 })), total, page: q.page, limit: q.limit };
}

export async function detailForAdmin(id: string, base: string) {
  const c = await Creator.findById(id).lean<ICreator>();
  if (!c) throw notFound('Creator');
  const [titles, stats, who] = await Promise.all([studioTitles(c, base), overview(c, 30), owners([c.owner_id])]);
  return { creator: { ...creatorDto(c, base), owner: who.get(c.owner_id) ?? null, quotaBytes: quotaOf(c) }, titles, stats };
}

/** Titles with something to review, the longest waiting first. */
async function waitingTitleIds() {
  const { CreatorEpisode } = await import('../Models');
  const ids = (await CreatorEpisode.distinct('anime_id', { status: 'review' })) as string[];
  const rows = await CreatorTitle.find({ status: { $in: ['review', 'approved'] }, anime_id: { $in: ids } }, { anime_id: 1 }).sort({ submitted_at: 1 }).lean();
  return rows.map((r) => r.anime_id);
}

export async function reviewQueue(base: string) {
  const ids = (await waitingTitleIds()).slice(0, 50);
  const titles = await CreatorTitle.find({ anime_id: { $in: ids } }).lean<ICreatorTitle[]>();
  const creators = new Map((await Creator.find({ _id: { $in: titles.map((t) => t.creator_id) } }).lean<ICreator[]>()).map((c) => [c._id, c]));
  return Promise.all(
    ids.flatMap((id) => titles.filter((t) => t.anime_id === id)).map(async (t) => ({ ...(await titleDetails(t, base)), creator: creatorDto(creators.get(t.creator_id)!, base) })),
  );
}

export async function titleForAdmin(animeId: string, base: string) {
  const t = await CreatorTitle.findOne({ anime_id: animeId }).lean<ICreatorTitle>();
  const c = t && (await Creator.findById(t.creator_id).lean<ICreator>());
  if (!t || !c) throw notFound('Title');
  return { ...(await titleDetails(t, base)), creator: creatorDto(c, base) };
}
