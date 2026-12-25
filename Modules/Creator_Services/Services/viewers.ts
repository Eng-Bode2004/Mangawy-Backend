// What viewers see and do: the creators' page, one creator, follows, likes and comments.
import { AppError, notFound } from '../../../common/errors';
import { TtlCache } from '../../../common/resilience';
import { Anime, AnimeEpisode, AnimeSeason, type IAnime } from '../../Anime_Services/Models';
import { cards } from '../../Anime_Services/Services/catalog';
import { User, UserProfile } from '../../Identity_Services/Models';
import { publicMediaUrl } from '../../Media_Services/Services/storage';
import { WatchingHistory } from '../../Progress_Services/Models';
import { Creator, CreatorEpisode, CreatorFollow, CreatorTitle, TitleComment, TitleLike, type ICreator, type ICreatorTitle } from '../Models';
import { publicCreatorDto } from './profile';

const DAY = 86_400_000;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const approved = { status: 'approved' as const };

/** Catalogue cards of creators' titles, in the order given, with their numbers. */
async function titleCards(titles: ICreatorTitle[], lang: string, base: string) {
  const rows = new Map((await Anime.find({ _id: { $in: titles.map((t) => t.anime_id) }, is_published: true }).lean<IAnime[]>()).map((a) => [a._id, a]));
  const shown = titles.filter((t) => rows.has(t.anime_id));
  const list = await cards(shown.map((t) => rows.get(t.anime_id)!), lang, base);
  return Promise.all(
    shown.map(async (t, i) => {
      const a = rows.get(t.anime_id)!;
      return { ...list[i]!, synopsis: a.synopsis, bannerUrl: await publicMediaUrl(a.banner_media_id, base), likes: t.like_count, premiere: a.next_episode_at ? { number: a.next_episode_number, at: a.next_episode_at } : null };
    }),
  );
}

async function withTitleCounts(creators: ICreator[], base: string) {
  const counts = new Map((await CreatorTitle.aggregate<{ _id: string; n: number }>([{ $match: { creator_id: { $in: creators.map((c) => c._id) }, live: true } }, { $group: { _id: '$creator_id', n: { $sum: 1 } } }])).map((x) => [x._id, x.n]));
  return creators.map((c) => ({ ...publicCreatorDto(c, base), titles: counts.get(c._id) ?? 0 }));
}

/** Most watched in the last two weeks, then the most liked. */
async function trending(limit: number) {
  const live = await CreatorTitle.find({ live: true }).lean<ICreatorTitle[]>();
  if (!live.length) return [];
  const views = new Map(
    (await WatchingHistory.aggregate<{ _id: string; n: number }>([{ $match: { anime_id: { $in: live.map((t) => t.anime_id) }, started_at: { $gte: new Date(Date.now() - 14 * DAY) } } }, { $group: { _id: { a: '$anime_id', u: '$user_id' } } }, { $group: { _id: '$_id.a', n: { $sum: 1 } } }])).map((x) => [x._id, x.n]),
  );
  const score = (t: ICreatorTitle) => (views.get(t.anime_id) ?? 0) * 3 + t.like_count * 2;
  return live.sort((a, b) => score(b) - score(a) || (b.last_episode_at?.getTime() ?? 0) - (a.last_episode_at?.getTime() ?? 0)).slice(0, limit);
}

const hubCache = new TtlCache<Awaited<ReturnType<typeof buildHub>>>(20);
async function buildHub(lang: string, base: string) {
  const [hot, fresh, creators, premieres] = await Promise.all([
    trending(18),
    CreatorTitle.find({ live: true }).sort({ last_episode_at: -1 }).limit(18).lean<ICreatorTitle[]>(),
    Creator.find(approved).sort({ verified: -1, follower_count: -1, created_at: 1 }).limit(60).lean<ICreator[]>(),
    CreatorEpisode.find({ status: 'approved', live: false, publish_at: { $gt: new Date() } }).sort({ publish_at: 1 }).limit(30).lean(),
  ]);
  const soonest = [...new Set(premieres.map((p) => p.anime_id))];
  const soon = await CreatorTitle.find({ anime_id: { $in: soonest }, live: true }).lean<ICreatorTitle[]>();
  soon.sort((a, b) => soonest.indexOf(a.anime_id) - soonest.indexOf(b.anime_id));
  return {
    trending: await titleCards(hot, lang, base),
    fresh: await titleCards(fresh, lang, base),
    premieres: (await titleCards(soon, lang, base)).filter((c) => c.premiere).slice(0, 12),
    // People without anything to watch yet are found through their own page only.
    creators: (await withTitleCounts(creators, base)).filter((c) => c.titles > 0).slice(0, 24),
  };
}

export async function hub(lang: string, base: string, userId: string | null) {
  const shared = await hubCache.wrap(`${lang}|${base}`, 15_000, () => buildHub(lang, base));
  if (!userId) return { ...shared, following: [] as string[], fromFollowing: [] as typeof shared.fresh };
  const following = (await CreatorFollow.find({ user_id: userId }, { creator_id: 1 }).lean()).map((f) => f.creator_id);
  const mine = following.length ? await CreatorTitle.find({ creator_id: { $in: following }, live: true }).sort({ last_episode_at: -1 }).limit(18).lean<ICreatorTitle[]>() : [];
  return { ...shared, following, fromFollowing: await titleCards(mine, lang, base) };
}
export const clearHubCache = () => hubCache.clear();

export async function listCreators(q: { search?: string; page: number; limit: number }, base: string) {
  const filter: Record<string, unknown> = { ...approved };
  if (q.search) {
    const rx = new RegExp(escapeRegex(q.search), 'i');
    filter.$or = [{ name: rx }, { handle: rx }];
  }
  const [total, rows] = await Promise.all([Creator.countDocuments(filter), Creator.find(filter).sort({ verified: -1, follower_count: -1, _id: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean<ICreator[]>()]);
  return { items: await withTitleCounts(rows, base), total, page: q.page, limit: q.limit };
}

export async function creatorPage(handle: string, lang: string, base: string, userId: string | null) {
  const c = await Creator.findOne({ handle: handle.toLowerCase(), ...approved }).lean<ICreator>();
  if (!c) throw notFound('Creator');
  const titles = await CreatorTitle.find({ creator_id: c._id, live: true }).sort({ last_episode_at: -1 }).lean<ICreatorTitle[]>();
  const ids = titles.map((t) => t.anime_id);
  const [items, views, episodes, following] = await Promise.all([
    titleCards(titles, lang, base),
    WatchingHistory.countDocuments({ anime_id: { $in: ids }, user_id: { $ne: c.owner_id } }),
    AnimeEpisode.countDocuments({ anime_id: { $in: ids }, is_published: true }),
    userId ? CreatorFollow.exists({ creator_id: c._id, user_id: userId }) : null,
  ]);
  return { creator: { ...publicCreatorDto(c, base), titles: items.length }, items, stats: { views, episodes, likes: titles.reduce((n, t) => n + t.like_count, 0) }, following: !!following, isMe: userId === c.owner_id };
}

const liveTitle = async (animeId: string) => {
  const t = await CreatorTitle.findOne({ anime_id: animeId, live: true }).lean<ICreatorTitle>();
  if (!t) throw notFound('Title');
  return t;
};

/** What a title's page adds for a creator's work; null for anything else. */
export async function titleExtras(animeId: string, base: string, userId: string | null) {
  const t = await CreatorTitle.findOne({ anime_id: animeId, live: true }).lean<ICreatorTitle>();
  const c = t && (await Creator.findOne({ _id: t.creator_id, ...approved }).lean<ICreator>());
  if (!t || !c) return { creator: null };
  const [liked, following, premieres] = await Promise.all([
    userId ? TitleLike.exists({ anime_id: animeId, user_id: userId }) : null,
    userId ? CreatorFollow.exists({ creator_id: c._id, user_id: userId }) : null,
    CreatorEpisode.find({ anime_id: animeId, status: 'approved', live: false, publish_at: { $gt: new Date() } }).sort({ publish_at: 1 }).limit(5).lean(),
  ]);
  const eps = await AnimeEpisode.find({ _id: { $in: premieres.map((p) => p.episode_id) } }, { episode_number: 1, title: 1, anime_season_id: 1 }).lean();
  const seasons = await AnimeSeason.find({ _id: { $in: eps.map((e) => e.anime_season_id) } }, { season_number: 1 }).lean();
  return {
    creator: publicCreatorDto(c, base),
    kind: t.kind,
    likes: t.like_count,
    comments: t.comment_count,
    liked: !!liked,
    following: !!following,
    isMe: userId === c.owner_id,
    premieres: premieres.flatMap((p) => {
      const e = eps.find((x) => x._id === p.episode_id);
      return e ? [{ number: e.episode_number, title: e.title, seasonNumber: seasons.find((s) => s._id === e.anime_season_id)?.season_number ?? 1, at: p.publish_at }] : [];
    }),
  };
}

const duplicate = (e: unknown) => (e as { code?: number }).code === 11000;

export async function setFollow(userId: string, creatorId: string, on: boolean) {
  const c = await Creator.findOne({ _id: creatorId, ...approved }, { owner_id: 1 }).lean();
  if (!c) throw notFound('Creator');
  if (c.owner_id === userId) throw new AppError('CONFLICT', 'You cannot follow yourself.', { details: { reason: 'SELF' } });
  if (on) {
    const added = await CreatorFollow.create({ creator_id: creatorId, user_id: userId }).then(() => true, (e) => { if (duplicate(e)) return false; throw e; });
    if (added) await Creator.updateOne({ _id: creatorId }, { $inc: { follower_count: 1 } });
  } else if ((await CreatorFollow.deleteOne({ creator_id: creatorId, user_id: userId })).deletedCount) await Creator.updateOne({ _id: creatorId }, { $inc: { follower_count: -1 } });
  clearHubCache();
  return { following: on, followers: (await Creator.findById(creatorId, { follower_count: 1 }).lean())!.follower_count };
}

export async function setLike(userId: string, animeId: string, on: boolean) {
  const t = await liveTitle(animeId);
  if (on) {
    const added = await TitleLike.create({ anime_id: animeId, user_id: userId }).then(() => true, (e) => { if (duplicate(e)) return false; throw e; });
    if (added) await CreatorTitle.updateOne({ _id: t._id }, { $inc: { like_count: 1 } });
  } else if ((await TitleLike.deleteOne({ anime_id: animeId, user_id: userId })).deletedCount) await CreatorTitle.updateOne({ _id: t._id }, { $inc: { like_count: -1 } });
  return { liked: on, likes: (await CreatorTitle.findById(t._id, { like_count: 1 }).lean())!.like_count };
}

// ── Comments ─────────────────────────────────────────────────────────────

export async function listComments(animeId: string, page: number, userId: string | null) {
  const limit = 20;
  const t = await CreatorTitle.findOne({ anime_id: animeId }).lean<ICreatorTitle>();
  if (!t) throw notFound('Title');
  const c = await Creator.findById(t.creator_id, { owner_id: 1 }).lean();
  const [total, rows] = await Promise.all([TitleComment.countDocuments({ anime_id: animeId }), TitleComment.find({ anime_id: animeId }).sort({ pinned: -1, created_at: -1 }).skip((page - 1) * limit).limit(limit).lean()]);
  const ids = [...new Set(rows.map((r) => r.user_id))];
  const [users, profiles] = await Promise.all([User.find({ _id: { $in: ids } }, { username: 1 }).lean(), UserProfile.find({ user_id: { $in: ids } }, { user_id: 1, display_name: 1 }).lean()]);
  const mine = userId === c?.owner_id;
  return {
    total,
    page,
    limit,
    items: rows.map((r) => ({
      id: r._id,
      text: r.text,
      pinned: r.pinned,
      createdAt: r.created_at,
      author: { name: profiles.find((p) => p.user_id === r.user_id)?.display_name ?? 'Otaku', username: (users.find((u) => u._id === r.user_id)?.username ?? null) as string | null, isCreator: r.user_id === c?.owner_id },
      canDelete: mine || r.user_id === userId,
      canPin: mine,
    })),
  };
}

export async function addComment(userId: string, animeId: string, text: string) {
  const t = await liveTitle(animeId);
  await TitleComment.create({ anime_id: animeId, user_id: userId, text });
  await CreatorTitle.updateOne({ _id: t._id }, { $inc: { comment_count: 1 } });
  return listComments(animeId, 1, userId);
}

const ownsTitle = async (userId: string, animeId: string) => {
  const t = await CreatorTitle.findOne({ anime_id: animeId }, { creator_id: 1 }).lean();
  return !!t && !!(await Creator.exists({ _id: t.creator_id, owner_id: userId }));
};

/** The writer, the title's creator, or a moderator. */
export async function deleteComment(userId: string, id: string, moderator = false) {
  const m = await TitleComment.findById(id).lean();
  if (!m) throw notFound('Comment');
  if (!moderator && m.user_id !== userId && !(await ownsTitle(userId, m.anime_id))) throw new AppError('FORBIDDEN', 'You cannot delete this comment.');
  if ((await TitleComment.deleteOne({ _id: id })).deletedCount) await CreatorTitle.updateOne({ anime_id: m.anime_id }, { $inc: { comment_count: -1 } });
}

/** One pinned comment per title. */
export async function pinComment(userId: string, id: string, pinned: boolean) {
  const m = await TitleComment.findById(id).lean();
  if (!m) throw notFound('Comment');
  if (!(await ownsTitle(userId, m.anime_id))) throw new AppError('FORBIDDEN', 'Only the creator can pin comments.');
  if (pinned) await TitleComment.updateMany({ anime_id: m.anime_id }, { pinned: false });
  await TitleComment.updateOne({ _id: id }, { pinned });
}
