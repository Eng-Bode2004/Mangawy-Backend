// Catalogue administration: create/edit/publish titles, seasons and episodes.
import { AppError, notFound } from '../../../common/errors';
import { invalidateCatalogCache } from '../../Content_Access_Services/Services/engine';
import { ContentProvider, StreamingAsset, Subtitle } from '../../Content_Access_Services/Models';
import { publicMediaUrl } from '../../Media_Services/Services/storage';
import { Anime, AnimeEpisode, AnimeEpisodeTranslation, AnimeGenre, AnimeSeason, AnimeTranslation, Genre, type IAnime, type IAnimeEpisode } from '../Models';
import { invalidateGenreCache, kindFilter, kindOf, SERIES_FORMATS, type TitleKind } from './catalog';

const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export interface AnimeInput extends Partial<Omit<IAnime, '_id' | 'created_at' | 'updated_at'>> {
  genres?: string[];
  translations?: { languageCode: string; title: string; synopsis?: string | null }[];
}

export async function setGenres(animeId: string, names: string[]) {
  const ids: string[] = [];
  for (const name of names) {
    const g = await Genre.findOneAndUpdate({ name }, { $setOnInsert: { name, slug: slugify(name) || name } }, { upsert: true, returnDocument: 'after' }).orFail();
    ids.push(g._id);
  }
  await AnimeGenre.deleteMany({ anime_id: animeId, genre_id: { $nin: ids } });
  for (const id of ids) await AnimeGenre.updateOne({ anime_id: animeId, genre_id: id }, { $setOnInsert: { anime_id: animeId, genre_id: id } }, { upsert: true });
  invalidateGenreCache();
}

async function setTranslations(animeId: string, list: NonNullable<AnimeInput['translations']>) {
  for (const t of list) {
    await AnimeTranslation.updateOne({ anime_id: animeId, language_code: t.languageCode.toLowerCase() }, { $set: { title: t.title, synopsis: t.synopsis ?? null } }, { upsert: true });
  }
}

export async function createAnime(input: AnimeInput) {
  const { genres, translations, ...fields } = input;
  const anime = await Anime.create({ ...fields, is_published: fields.is_published ?? false });
  if (genres) await setGenres(anime._id, genres);
  if (translations) await setTranslations(anime._id, translations);
  invalidateCatalogCache();
  return adminAnime(anime._id);
}

export async function updateAnime(id: string, input: AnimeInput) {
  const anime = await Anime.findById(id);
  if (!anime) throw notFound('Anime');
  const before = anime.toObject();
  const { genres, translations, ...fields } = input;
  anime.set(fields);
  await anime.save();
  if (genres) await setGenres(anime._id, genres);
  if (translations) await setTranslations(anime._id, translations);
  invalidateCatalogCache();
  return { before, after: await adminAnime(anime._id) };
}

export async function adminAnime(id: string, apiBase = '') {
  const anime = await Anime.findById(id).lean();
  if (!anime) throw notFound('Anime');
  const [seasons, episodes, translations, genreLinks] = await Promise.all([
    AnimeSeason.find({ anime_id: id }).sort({ season_number: 1 }).lean(),
    AnimeEpisode.find({ anime_id: id }).sort({ episode_number: 1 }).lean(),
    AnimeTranslation.find({ anime_id: id }).lean(),
    AnimeGenre.find({ anime_id: id }).lean(),
  ]);
  const genres = await Genre.find({ _id: { $in: genreLinks.map((g) => g.genre_id) } }, { name: 1 }).lean();
  const assets = await StreamingAsset.find({ episode_id: { $in: episodes.map((e) => e._id) } }, { episode_id: 1, is_active: 1, protocol: 1, availability: 1, provider_id: 1, external_asset_reference: 1, created_at: 1 }).lean();
  const subs = await Subtitle.find({ episode_id: { $in: episodes.map((e) => e._id) } }, { episode_id: 1, language_code: 1 }).lean();
  const providers = new Map((await ContentProvider.find({ _id: { $in: [...new Set(assets.map((a) => a.provider_id))] } }, { name: 1, adapter: 1, is_active: 1, configuration: 1 }).lean()).map((p) => [p._id, p]));
  const { episodeVideoStates } = await import('../../Media_Services/Services/uploads/service');
  const { animeCast } = await import('./discover');
  const [states, cast, anilist, cover, banner] = await Promise.all([
    episodeVideoStates(id),
    animeCast(id),
    aniListIdOf(id),
    publicMediaUrl(anime.cover_media_id, apiBase),
    publicMediaUrl(anime.banner_media_id, apiBase),
  ]);
  const state = new Map(states.episodes.map((e) => [e.id, e]));
  // A pasted link is stored as a full URL; return it verbatim. A relative reference
  // is still joined onto origin_base_url for older records.
  const linkUrl = (a: (typeof assets)[number]) => {
    const p = providers.get(a.provider_id);
    if ((p?.adapter !== 'LICENSED_ORIGIN' && p?.adapter !== 'PARTNER_EMBED') || !a.external_asset_reference) return null;
    if (/^https?:\/\//i.test(a.external_asset_reference)) return a.external_asset_reference;
    try {
      return new URL(a.external_asset_reference, p.configuration?.origin_base_url ?? undefined).toString();
    } catch {
      return null;
    }
  };
  const sourceOf = (a: (typeof assets)[number]): 'LINK' | 'EMBED' | 'UPLOAD' => {
    const p = providers.get(a.provider_id);
    if (p?.adapter === 'LICENSED_ORIGIN') return 'LINK';
    if (p?.adapter === 'PARTNER_EMBED') return 'EMBED';
    return 'UPLOAD';
  };
  return {
    anime,
    kind: kindOf(anime.format),
    coverUrl: cover,
    bannerUrl: banner,
    anilistId: anilist,
    genres: genres.map((g) => g.name),
    translations,
    cast,
    seasons: seasons.map((s) => ({
      ...s,
      episodes: episodes
          .filter((e) => e.anime_season_id === s._id)
          .map((e) => ({
            ...e,
            videoState: state.get(e._id)?.state ?? 'MISSING_VIDEO',
            uploadId: state.get(e._id)?.uploadId ?? null,
            uploadError: state.get(e._id)?.uploadError ?? null,
            upload: state.get(e._id)?.upload ?? null,
            assets: assets
                .filter((a) => a.episode_id === e._id)
                .map((a) => ({
                  ...a,
                  source: sourceOf(a),
                  providerName: providers.get(a.provider_id)?.name ?? null,
                  providerActive: providers.get(a.provider_id)?.is_active ?? false,
                  url: linkUrl(a),
                })),
            subtitles: subs.filter((x) => x.episode_id === e._id).map((x) => x.language_code),
          })),
    })),
  };
}

async function aniListIdOf(animeId: string) {
  const { ExternalContentId } = await import('../../Integrations_Services/Models');
  const { aniListSourceId } = await import('../../Integrations_Services/Services/anilist');
  const m = await ExternalContentId.findOne({ source_id: await aniListSourceId(), content_type: 'ANIME', internal_content_id: animeId }, { external_id: 1 }).lean();
  return m ? Number(m.external_id) : null;
}

export interface AdminAnimeQuery {
  q?: string;
  kind?: TitleKind;
  format?: IAnime['format'];
  status?: IAnime['status'];
  year?: number;
  /** none: no playable episode yet; some: at least one; complete: every episode. */
  video?: 'none' | 'some' | 'complete';
  published?: boolean;
  sort: 'popular' | 'updated' | 'title' | 'newest' | 'year';
  page: number;
  limit: number;
}

const ADMIN_SORTS: Record<AdminAnimeQuery['sort'], Record<string, 1 | -1>> = {
  popular: { popularity_score: -1, _id: 1 },
  updated: { updated_at: -1, _id: 1 },
  title: { title: 1, _id: 1 },
  newest: { created_at: -1, _id: 1 },
  year: { season_year: -1, popularity_score: -1, _id: 1 },
};

export async function listAdminAnime(q: AdminAnimeQuery, apiBase = '') {
  const filter: Record<string, unknown> = { ...(q.kind ? kindFilter(q.kind) : {}) };
  if (q.format) filter.format = q.format;
  if (q.status) filter.status = q.status;
  if (q.year) filter.season_year = q.year;
  if (q.published !== undefined) filter.is_published = q.published;
  if (q.q) {
    const rx = new RegExp(q.q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ title: rx }, { original_title: rx }, { alternative_titles: rx }];
  }
  const { readyEpisodeIds } = await import('../../Integrations_Services/Services/catalogSync');
  const ready = [...(await readyEpisodeIds())];
  // Per-title counts of playable episodes (few titles have video, so this stays small).
  const readyByAnime = new Map(
      (await AnimeEpisode.aggregate<{ _id: string; n: number }>([{ $match: { _id: { $in: ready } } }, { $group: { _id: '$anime_id', n: { $sum: 1 } } }])).map((x) => [x._id, x.n]),
  );
  if (q.video) {
    const withVideo = [...readyByAnime.keys()];
    if (q.video === 'none') filter._id = { $nin: withVideo };
    else {
      const totals = await AnimeEpisode.aggregate<{ _id: string; n: number }>([{ $match: { anime_id: { $in: withVideo } } }, { $group: { _id: '$anime_id', n: { $sum: 1 } } }]);
      const complete = totals.filter((t) => (readyByAnime.get(t._id) ?? 0) >= t.n).map((t) => t._id);
      filter._id = { $in: q.video === 'complete' ? complete : withVideo };
    }
  }
  const [total, rows, kinds] = await Promise.all([
    Anime.countDocuments(filter),
    Anime.find(filter).sort(ADMIN_SORTS[q.sort]).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    Anime.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$format', n: { $sum: 1 } } }]),
  ]);
  const counts = await AnimeEpisode.aggregate<{ _id: string; total: number; published: number }>([
    { $match: { anime_id: { $in: rows.map((r) => r._id) } } },
    { $group: { _id: '$anime_id', total: { $sum: 1 }, published: { $sum: { $cond: ['$is_published', 1, 0] } } } },
  ]);
  const c = new Map(counts.map((x) => [x._id, x]));
  const covers = await Promise.all(rows.map((r) => publicMediaUrl(r.cover_media_id, apiBase)));
  const byFormat = Object.fromEntries(kinds.map((k) => [k._id, k.n])) as Record<string, number>;
  const sum = (fs: string[]) => fs.reduce((n, f) => n + (byFormat[f] ?? 0), 0);
  return {
    items: rows.map((r, i) => ({
      id: r._id,
      title: r.title,
      originalTitle: r.original_title,
      format: r.format,
      kind: kindOf(r.format),
      status: r.status,
      seasonYear: r.season_year,
      studios: r.studios ?? [],
      averageScore: r.average_score,
      popularity: r.popularity_score,
      coverUrl: covers[i] ?? null,
      isPublished: r.is_published,
      episodes: c.get(r._id)?.total ?? 0,
      publishedEpisodes: c.get(r._id)?.published ?? 0,
      episodesWithVideo: readyByAnime.get(r._id) ?? 0,
      enriched: !!r.enriched_at,
      updatedAt: r.updated_at,
    })),
    page: q.page,
    limit: q.limit,
    total,
    pages: Math.ceil(total / q.limit),
    counts: {
      all: Object.values(byFormat).reduce((a, b) => a + b, 0),
      movie: byFormat.MOVIE ?? 0,
      series: sum(SERIES_FORMATS),
      music: sum(Object.keys(byFormat).filter((f) => f !== 'MOVIE' && !SERIES_FORMATS.includes(f as IAnime['format']))),
      withVideo: readyByAnime.size,
      episodesWithVideo: ready.length,
    },
  };
}

export async function createSeason(animeId: string, input: { season_number: number; title?: string | null; start_date?: Date | null; end_date?: Date | null; episode_count?: number | null }) {
  if (!(await Anime.exists({ _id: animeId }))) throw notFound('Anime');
  const s = await AnimeSeason.create({ anime_id: animeId, ...input });
  invalidateCatalogCache();
  return s.toObject();
}

export type EpisodeInput = Partial<Omit<IAnimeEpisode, '_id' | 'anime_id' | 'anime_season_id' | 'created_at' | 'updated_at'>> & {
  translations?: { languageCode: string; title?: string | null; synopsis?: string | null }[];
};

export function checkMarkers(e: Partial<IAnimeEpisode>) {
  const pairs: [number | null | undefined, number | null | undefined, string][] = [
    [e.intro_start_seconds, e.intro_end_seconds, 'intro'],
    [e.outro_start_seconds, e.outro_end_seconds, 'outro'],
  ];
  for (const [a, b, name] of pairs) {
    if (a != null && b != null && b <= a) throw new AppError('VALIDATION_FAILED', `The ${name} must end after it starts.`, { field: `${name}_end_seconds` });
    if (e.duration_seconds && b != null && b > e.duration_seconds) throw new AppError('VALIDATION_FAILED', `The ${name} ends after the episode does.`, { field: `${name}_end_seconds` });
  }
}

async function setEpisodeTranslations(episodeId: string, list: NonNullable<EpisodeInput['translations']>) {
  for (const t of list) {
    await AnimeEpisodeTranslation.updateOne({ episode_id: episodeId, language_code: t.languageCode.toLowerCase() }, { $set: { title: t.title ?? null, synopsis: t.synopsis ?? null } }, { upsert: true });
  }
}

export async function createEpisode(seasonId: string, input: EpisodeInput & { episode_number: number }) {
  const season = await AnimeSeason.findById(seasonId).lean();
  if (!season) throw notFound('Season');
  const { translations, ...fields } = input;
  checkMarkers(fields);
  const ep = await AnimeEpisode.create({ ...fields, anime_season_id: season._id, anime_id: season.anime_id });
  if (translations) await setEpisodeTranslations(ep._id, translations);
  invalidateCatalogCache();
  return ep.toObject();
}

export async function updateEpisode(id: string, input: EpisodeInput) {
  const ep = await AnimeEpisode.findById(id);
  if (!ep) throw notFound('Episode');
  const before = ep.toObject();
  const { translations, ...fields } = input;
  ep.set(fields);
  checkMarkers(ep.toObject());
  await ep.save();
  if (translations) await setEpisodeTranslations(ep._id, translations);
  invalidateCatalogCache();
  return { before, after: ep.toObject() };
}