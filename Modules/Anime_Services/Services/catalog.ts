// Public catalogue: search, details, seasons and episodes of published titles.
import { notFound } from '../../../common/errors';
import { TtlCache } from '../../../common/resilience';
import { publicMediaUrl } from '../../Media_Services/Services/storage';
import { ContentProvider, StreamingAsset } from '../../Content_Access_Services/Models';
import { Creator, CreatorTitle } from '../../Creator_Services/Models';
import { arabicTitleOf } from './arabicTitles';
import { Anime, AnimeEpisode, AnimeEpisodeTranslation, AnimeGenre, AnimeSeason, AnimeTranslation, Genre, type IAnime } from '../Models';
import { HOME_LAYOUT_ID, HomeLayout } from '../Models/home';

/** How the website and app list titles: films, shows (TV, OVA, ONA, specials) and music videos. */
export type TitleKind = 'movie' | 'series' | 'music';
/** Accepted in requests; 'other' is the old name of 'music', kept for older app builds. */
export const TITLE_KIND_PARAMS = ['movie', 'series', 'music', 'other'] as const;
export const titleKindParam = (k: (typeof TITLE_KIND_PARAMS)[number]): TitleKind => (k === 'other' ? 'music' : k);
export const SERIES_FORMATS: IAnime['format'][] = ['TV', 'OVA', 'ONA', 'SPECIAL'];
export const kindOf = (format: IAnime['format']): TitleKind => (format === 'MOVIE' ? 'movie' : SERIES_FORMATS.includes(format) ? 'series' : 'music');
/** Anime filter for a kind. */
export const kindFilter = (kind: TitleKind) => (kind === 'movie' ? { format: 'MOVIE' } : kind === 'series' ? { format: { $in: SERIES_FORMATS } } : { format: { $nin: ['MOVIE', ...SERIES_FORMATS] } });

export interface CatalogQuery {
  q?: string;
  kind?: TitleKind;
  /** Only titles that can be watched now. */
  available?: boolean;
  genre?: string;
  format?: IAnime['format'];
  status?: IAnime['status'];
  season?: NonNullable<IAnime['season']>;
  year?: number;
  sort: 'popular' | 'score' | 'newest' | 'title';
  page: number;
  limit: number;
  lang: string;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const SORTS: Record<CatalogQuery['sort'], Record<string, 1 | -1>> = {
  popular: { popularity_score: -1, _id: 1 },
  score: { average_score: -1, popularity_score: -1, _id: 1 },
  newest: { season_year: -1, start_date: -1, _id: 1 },
  title: { title: 1, _id: 1 },
};

const genreCache = new TtlCache<{ _id: string; name: string; slug: string }[]>(10);

async function genresById() {
  const list = await genreCache.wrap('all', 60_000, async () => Genre.find({}, { name: 1, slug: 1 }).sort({ name: 1 }).lean());
  return new Map(list.map((g) => [g._id, g]));
}

/** Playable episodes per title (an active, available video on an active source). */
export async function playableEpisodeCounts(animeIds: string[]): Promise<Map<string, number>> {
  if (!animeIds.length) return new Map();
  const { readyEpisodeIds } = await import('../../Integrations_Services/Services/catalogSync');
  const eps = await AnimeEpisode.find({ anime_id: { $in: animeIds }, is_published: true }, { anime_id: 1 }).lean();
  const ready = await readyEpisodeIds(eps.map((e) => e._id));
  const n = new Map<string, number>();
  for (const e of eps) if (ready.has(e._id)) n.set(e.anime_id, (n.get(e.anime_id) ?? 0) + 1);
  return n;
}

const withVideoCache = new TtlCache<string[]>(2);
/** Forgets which titles have video (after a source is added or removed). */
export const clearVideoAvailability = () => withVideoCache.clear();
/** Ids of titles with at least one playable episode (cached for a minute). */
export async function animeIdsWithVideo(): Promise<string[]> {
  return withVideoCache.wrap('ids', 60_000, async () => {
    const { readyEpisodeIds } = await import('../../Integrations_Services/Services/catalogSync');
    const ready = [...(await readyEpisodeIds())];
    return (await AnimeEpisode.distinct('anime_id', { _id: { $in: ready }, is_published: true })) as string[];
  });
}

async function creatorsOf(animeIds: string[]) {
  const titles = await CreatorTitle.find({ anime_id: { $in: animeIds } }, { anime_id: 1, creator_id: 1 }).lean();
  if (!titles.length) return new Map<string, { handle: string; name: string; verified: boolean }>();
  const people = new Map((await Creator.find({ _id: { $in: titles.map((t) => t.creator_id) } }, { handle: 1, name: 1, verified: 1 }).lean()).map((c) => [c._id, c]));
  return new Map(
    titles.flatMap((t) => {
      const c = people.get(t.creator_id);
      return c ? [[t.anime_id, { handle: c.handle, name: c.name, verified: c.verified }] as const] : [];
    }),
  );
}

export async function cards(rows: IAnime[], lang: string, apiBase: string) {
  const ids = rows.map((r) => r._id);
  const [translations, links, genres, playable, creators] = await Promise.all([
    AnimeTranslation.find({ anime_id: { $in: ids }, language_code: lang }).lean(),
    AnimeGenre.find({ anime_id: { $in: ids } }).lean(),
    genresById(),
    playableEpisodeCounts(ids),
    creatorsOf(ids),
  ]);
  const tr = new Map(translations.map((t) => [t.anime_id, t]));
  return Promise.all(
    rows.map(async (a) => ({
      id: a._id,
      title: tr.get(a._id)?.title ?? a.title,
      originalTitle: a.original_title,
      format: a.format,
      kind: kindOf(a.format),
      status: a.status,
      season: a.season,
      seasonYear: a.season_year,
      episodeCount: a.episode_count,
      playableEpisodes: playable.get(a._id) ?? 0,
      averageScore: a.average_score,
      popularity: a.popularity_score,
      ageRating: a.age_rating,
      coverUrl: await publicMediaUrl(a.cover_media_id, apiBase),
      /** Who made it, for titles published by a creator on Mangawy. */
      creator: creators.get(a._id) ?? null,
      genres: links
        .filter((l) => l.anime_id === a._id)
        .map((l) => genres.get(l.genre_id as string))
        .filter(Boolean)
        .map((g) => ({ name: g!.name, slug: g!.slug })),
    })),
  );
}

/** Titles an admin placed at the top of the Series or Movies list. */
async function placedFirst(q: CatalogQuery): Promise<string[]> {
  if (q.sort !== 'popular' || q.q || (q.kind !== 'series' && q.kind !== 'movie')) return [];
  const saved = await HomeLayout.findById(HOME_LAYOUT_ID, { sections: 1 }).lean();
  return saved?.sections.find((s) => s.key === (q.kind === 'movie' ? 'movies' : 'series'))?.anime_ids ?? [];
}

export async function searchAnime(q: CatalogQuery, apiBase: string) {
  const filter: Record<string, unknown> = { is_published: true, ...(q.kind ? kindFilter(q.kind) : {}) };
  if (q.available) filter._id = { $in: await animeIdsWithVideo() };
  if (q.format) filter.format = q.format;
  if (q.status) filter.status = q.status;
  if (q.season) filter.season = q.season;
  if (q.year) filter.season_year = q.year;
  const and: Record<string, unknown>[] = [];
  if (q.q) {
    const rx = new RegExp(escape(q.q.trim()), 'i');
    const viaTranslation = await AnimeTranslation.find({ title: rx }, { anime_id: 1 }).limit(500).lean();
    const or: Record<string, unknown>[] = [{ title: rx }, { original_title: rx }, { alternative_titles: rx }, { _id: { $in: viaTranslation.map((t) => t.anime_id) } }];
    // Arabic names people use ("هجوم العمالقة") for titles AniList only has in Latin script.
    const known = arabicTitleOf(q.q);
    if (known) {
      const krx = new RegExp(escape(known), 'i');
      or.push({ title: krx }, { original_title: krx }, { alternative_titles: krx });
    }
    and.push({ $or: or });
  }
  if (q.genre) {
    const g = await Genre.findOne({ slug: q.genre.toLowerCase() }).lean();
    const ids = g ? (await AnimeGenre.find({ genre_id: g._id }, { anime_id: 1 }).lean()).map((x) => x.anime_id) : [];
    and.push({ _id: { $in: ids } });
  }
  if (and.length) filter.$and = and;
  // The placed titles that match come first, in their order; the usual order goes on without them.
  const placed = await placedFirst(q);
  const matching = placed.length ? await Anime.find({ $and: [filter, { _id: { $in: placed } }] }).lean() : [];
  const lead = placed.map((id) => matching.find((a) => a._id === id)).filter((a) => !!a);
  const from = (q.page - 1) * q.limit;
  const top = lead.slice(from, from + q.limit);
  const left = q.limit - top.length;
  const [total, rest] = await Promise.all([
    Anime.countDocuments(filter),
    left
      ? Anime.find(lead.length ? { $and: [filter, { _id: { $nin: lead.map((a) => a._id) } }] } : filter)
          .sort(SORTS[q.sort])
          .skip(Math.max(0, from - lead.length))
          .limit(left)
          .lean()
      : [],
  ]);
  const rows = [...top, ...rest];
  return { items: await cards(rows, q.lang, apiBase), page: q.page, limit: q.limit, total, pages: Math.ceil(total / q.limit) };
}

async function publishedAnime(id: string) {
  const a = await Anime.findOne({ _id: id, is_published: true }).lean();
  if (!a) throw notFound('Anime');
  return a;
}

///----------------------------------------------New Feature --------------------------------------------
/** Episodes that have at least one active asset from an active provider. */
async function episodesWithVideo(episodeIds: string[]) {
  const assets = await StreamingAsset.find(
      { episode_id: { $in: episodeIds }, is_active: true },
      { episode_id: 1, provider_id: 1, language_code: 1, audio_languages: 1 },
  ).lean();
  const active = new Set(
      (await ContentProvider.find(
          { _id: { $in: [...new Set(assets.map((a) => a.provider_id))] }, is_active: true },
          { _id: 1 },
      ).lean()).map((p) => p._id),
  );
  const out = new Map<string, Set<string>>();
  for (const a of assets) {
    if (!active.has(a.provider_id)) continue;
    const langs = out.get(a.episode_id) ?? new Set<string>();
    for (const l of a.audio_languages.length ? a.audio_languages : [a.language_code]) {
      if (l) langs.add(l);
    }
    out.set(a.episode_id, langs);
  }
  return out;
}
//-----------------------------------------------------------------------------------------------------------------
export async function animeDetails(id: string, lang: string, apiBase: string) {
  const a = await publishedAnime(id);
  const [[card], translation, seasons] = await Promise.all([
    cards([a], lang, apiBase),
    AnimeTranslation.findOne({ anime_id: a._id, language_code: lang }).lean(),
    listSeasons(a._id),
  ]);
  return {
    ...card!,
    synopsis: translation?.synopsis ?? a.synopsis,
    episodeDurationMinutes: a.episode_duration_minutes,
    sourceMaterial: a.source_material,
    startDate: a.start_date,
    endDate: a.end_date,
    bannerUrl: await publicMediaUrl(a.banner_media_id, apiBase),
    studios: a.studios ?? [],
    themes: a.tags ?? [],
    nextEpisode: a.next_episode_number && a.next_episode_at ? { number: a.next_episode_number, airsAt: a.next_episode_at } : null,
    seasons,
  };
}

export async function listSeasons(animeId: string) {
  const seasons = await AnimeSeason.find({ anime_id: animeId }).sort({ season_number: 1 }).lean();
  const counts = await AnimeEpisode.aggregate<{ _id: string; n: number }>([
    { $match: { anime_id: animeId, is_published: true } },
    { $group: { _id: '$anime_season_id', n: { $sum: 1 } } },
  ]);
  const n = new Map(counts.map((c) => [c._id, c.n]));
  return seasons
    .filter((s) => n.get(s._id))
    .map((s) => ({ id: s._id, number: s.season_number, title: s.title, startDate: s.start_date, endDate: s.end_date, episodeCount: s.episode_count, publishedEpisodes: n.get(s._id) ?? 0 }));
}

export async function listEpisodes(animeId: string, seasonId: string | undefined, lang: string, apiBase: string) {
  await publishedAnime(animeId);
  const filter: Record<string, unknown> = { anime_id: animeId, is_published: true };
  if (seasonId) filter.anime_season_id = seasonId;
  const [episodes, seasons] = await Promise.all([AnimeEpisode.find(filter).lean(), AnimeSeason.find({ anime_id: animeId }, { season_number: 1 }).lean()]);
  const order = new Map(seasons.map((s) => [s._id, s.season_number]));
  episodes.sort((a, b) => (order.get(a.anime_season_id) ?? 0) - (order.get(b.anime_season_id) ?? 0) || a.episode_number - b.episode_number);
  const ids = episodes.map((e) => e._id);
  const [video, translations] = await Promise.all([episodesWithVideo(ids), AnimeEpisodeTranslation.find({ episode_id: { $in: ids }, language_code: lang }).lean()]);
  const tr = new Map(translations.map((t) => [t.episode_id as string, t as { title?: string | null; synopsis?: string | null }]));
  return Promise.all(
    episodes.map(async (e) => ({
      id: e._id,
      seasonId: e.anime_season_id,
      seasonNumber: order.get(e.anime_season_id) ?? null,
      number: e.episode_number,
      title: tr.get(e._id)?.title ?? e.title,
      synopsis: tr.get(e._id)?.synopsis ?? e.synopsis,
      durationSeconds: e.duration_seconds,
      airDate: e.air_date,
      thumbnailUrl: await publicMediaUrl(e.thumbnail_media_id, apiBase),
      hasVideo: video.has(e._id),
      audioLanguages: [...(video.get(e._id) ?? [])],
    })),
  );
}

export async function listGenres() {
  return [...(await genresById()).values()].map((g) => ({ name: g.name, slug: g.slug }));
}

export function invalidateGenreCache() {
  genreCache.clear();
}
