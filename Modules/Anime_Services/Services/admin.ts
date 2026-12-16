// Catalogue administration: create/edit/publish titles, seasons and episodes.
import { AppError, notFound } from '../../../common/errors';
import { invalidateCatalogCache } from '../../Content_Access_Services/Services/engine';
import { StreamingAsset, Subtitle } from '../../Content_Access_Services/Models';
import { Anime, AnimeEpisode, AnimeEpisodeTranslation, AnimeGenre, AnimeSeason, AnimeTranslation, Genre, type IAnime, type IAnimeEpisode } from '../Models';
import { invalidateGenreCache } from './catalog';

const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export interface AnimeInput extends Partial<Omit<IAnime, '_id' | 'created_at' | 'updated_at'>> {
  genres?: string[];
  translations?: { languageCode: string; title: string; synopsis?: string | null }[];
}

async function setGenres(animeId: string, names: string[]) {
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

export async function adminAnime(id: string) {
  const anime = await Anime.findById(id).lean();
  if (!anime) throw notFound('Anime');
  const [seasons, episodes, translations, genreLinks] = await Promise.all([
    AnimeSeason.find({ anime_id: id }).sort({ season_number: 1 }).lean(),
    AnimeEpisode.find({ anime_id: id }).sort({ episode_number: 1 }).lean(),
    AnimeTranslation.find({ anime_id: id }).lean(),
    AnimeGenre.find({ anime_id: id }).lean(),
  ]);
  const genres = await Genre.find({ _id: { $in: genreLinks.map((g) => g.genre_id) } }, { name: 1 }).lean();
  const assets = await StreamingAsset.find({ episode_id: { $in: episodes.map((e) => e._id) } }, { episode_id: 1, is_active: 1, protocol: 1, availability: 1, provider_id: 1 }).lean();
  const subs = await Subtitle.find({ episode_id: { $in: episodes.map((e) => e._id) } }, { episode_id: 1, language_code: 1 }).lean();
  return {
    anime,
    genres: genres.map((g) => g.name),
    translations,
    seasons: seasons.map((s) => ({
      ...s,
      episodes: episodes
        .filter((e) => e.anime_season_id === s._id)
        .map((e) => ({
          ...e,
          assets: assets.filter((a) => a.episode_id === e._id),
          subtitles: subs.filter((x) => x.episode_id === e._id).map((x) => x.language_code),
        })),
    })),
  };
}

export async function listAdminAnime(q: { q?: string; page: number; limit: number }) {
  const filter: Record<string, unknown> = {};
  if (q.q) filter.title = new RegExp(q.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const [total, rows] = await Promise.all([Anime.countDocuments(filter), Anime.find(filter).sort({ updated_at: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean()]);
  const counts = await AnimeEpisode.aggregate<{ _id: string; total: number; published: number }>([
    { $match: { anime_id: { $in: rows.map((r) => r._id) } } },
    { $group: { _id: '$anime_id', total: { $sum: 1 }, published: { $sum: { $cond: ['$is_published', 1, 0] } } } },
  ]);
  const c = new Map(counts.map((x) => [x._id, x]));
  return {
    items: rows.map((r) => ({ id: r._id, title: r.title, format: r.format, status: r.status, seasonYear: r.season_year, isPublished: r.is_published, episodes: c.get(r._id)?.total ?? 0, publishedEpisodes: c.get(r._id)?.published ?? 0, updatedAt: r.updated_at })),
    page: q.page,
    limit: q.limit,
    total,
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

function checkMarkers(e: Partial<IAnimeEpisode>) {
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
