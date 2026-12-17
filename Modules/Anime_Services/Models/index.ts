// 3. Anime module: titles, seasons, episodes, genres and translations.
// Postgres types map to MongoDB like the Identity module: UUID strings as _id,
// FK fields hold the other row's UUID, unique constraints become unique indexes.
import { Schema, model } from 'mongoose';
import { titleKeys } from '../../../common/titles';
import { ref, tableOptions, uuidId } from '../../Identity_Services/Models/shared';
import { castModels } from './cast';

export const ANIME_FORMATS = ['TV', 'MOVIE', 'OVA', 'ONA', 'SPECIAL', 'MUSIC'] as const;
export const ANIME_STATUSES = ['NOT_YET_RELEASED', 'RELEASING', 'FINISHED', 'CANCELLED'] as const;
export const SEASONS = ['WINTER', 'SPRING', 'SUMMER', 'FALL'] as const;
export const SOURCE_MATERIALS = ['MANGA', 'LIGHT_NOVEL', 'NOVEL', 'ORIGINAL', 'GAME', 'OTHER'] as const;

export interface IAnime {
  _id: string;
  franchise_id: string | null;
  title: string;
  original_title: string | null;
  synopsis: string | null;
  format: (typeof ANIME_FORMATS)[number];
  status: (typeof ANIME_STATUSES)[number];
  season: (typeof SEASONS)[number] | null;
  season_year: number | null;
  episode_count: number | null;
  episode_duration_minutes: number | null;
  source_material: (typeof SOURCE_MATERIALS)[number] | null;
  age_rating: string | null;
  start_date: Date | null;
  end_date: Date | null;
  cover_media_id: string | null;
  banner_media_id: string | null;
  average_score: number | null;
  popularity_score: number;
  is_published: boolean;
  /** Next episode to air and when (from the metadata source while RELEASING). */
  next_episode_number: number | null;
  next_episode_at: Date | null;
  /** Main animation studios (from the metadata source). */
  studios: string[];
  /** Romaji, English, native and synonym titles. */
  alternative_titles: string[];
  /** Normalised forms of every title, for matching uploaded file names. */
  title_keys: string[];
  /** Themes ("Time Travel", "Revenge"…): AniList tags without spoilers. */
  tags: string[];
  /** When cast, themes and story text were last fetched (null = not yet). */
  enriched_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** 3.1 anime */
const animeSchema = new Schema<IAnime>(
  {
    _id: uuidId,
    franchise_id: { type: String, default: null, index: true },
    title: { type: String, required: true, trim: true, maxlength: 255 },
    original_title: { type: String, trim: true, maxlength: 255, default: null },
    synopsis: { type: String, maxlength: 20_000, default: null },
    format: { type: String, enum: ANIME_FORMATS, required: true },
    status: { type: String, enum: ANIME_STATUSES, required: true },
    season: { type: String, enum: [...SEASONS, null], default: null },
    season_year: { type: Number, min: 1900, max: 2200, default: null },
    episode_count: { type: Number, min: 0, default: null },
    episode_duration_minutes: { type: Number, min: 0, max: 1000, default: null },
    source_material: { type: String, enum: [...SOURCE_MATERIALS, null], default: null },
    age_rating: { type: String, maxlength: 20, default: null },
    start_date: { type: Date, default: null },
    end_date: { type: Date, default: null },
    cover_media_id: ref('MediaAsset', false),
    banner_media_id: ref('MediaAsset', false),
    average_score: { type: Number, min: 0, max: 100, default: null },
    popularity_score: { type: Number, min: 0, default: 0 },
    is_published: { type: Boolean, required: true, default: false },
    next_episode_number: { type: Number, min: 0, default: null },
    next_episode_at: { type: Date, default: null },
    studios: { type: [String], default: [] },
    alternative_titles: { type: [String], default: [] },
    title_keys: { type: [String], default: [], index: true },
    tags: { type: [String], default: [], index: true },
    enriched_at: { type: Date, default: null },
  },
  tableOptions('anime'),
);
animeSchema.index({ title: 'text', original_title: 'text', alternative_titles: 'text' }, { weights: { title: 3, original_title: 2, alternative_titles: 2 }, default_language: 'none', name: 'anime_titles_text' });
animeSchema.pre('save', function () {
  if (this.isModified('title') || this.isModified('original_title') || this.isModified('alternative_titles') || this.isNew) {
    this.title_keys = titleKeys([this.title, this.original_title, ...(this.alternative_titles ?? [])]);
  }
});
animeSchema.index({ is_published: 1, popularity_score: -1 });
animeSchema.index({ is_published: 1, season_year: -1, season: 1 });
animeSchema.index({ is_published: 1, format: 1, popularity_score: -1 });
animeSchema.index({ studios: 1 });
animeSchema.index({ enriched_at: 1 });
export const Anime = model<IAnime>('Anime', animeSchema);

// A title with no letters or digits gets [''] so the backfill does not pick it up again.
const keysOrPlaceholder = (titles: (string | null | undefined)[]) => {
  const k = titleKeys(titles);
  return k.length ? k : [''];
};

/** Fills title_keys on titles saved before they existed (runs at start-up; cheap when none are missing). */
export async function backfillTitleKeys() {
  let n = 0;
  for (;;) {
    const batch = await Anime.find({ $or: [{ title_keys: { $exists: false } }, { title_keys: { $size: 0 } }] }, { title: 1, original_title: 1, alternative_titles: 1 }).limit(500).lean();
    if (!batch.length) return n;
    await Anime.bulkWrite(batch.map((a) => ({ updateOne: { filter: { _id: a._id }, update: { $set: { title_keys: keysOrPlaceholder([a.title, a.original_title, ...(a.alternative_titles ?? [])]) } } } })));
    n += batch.length;
  }
}

export interface IAnimeSeason {
  _id: string;
  anime_id: string;
  season_number: number;
  title: string | null;
  start_date: Date | null;
  end_date: Date | null;
  episode_count: number | null;
  created_at: Date;
  updated_at: Date;
}

/** 3.3 anime_seasons. Unique (anime_id, season_number). */
const animeSeasonSchema = new Schema<IAnimeSeason>(
  {
    _id: uuidId,
    anime_id: ref('Anime'),
    season_number: { type: Number, required: true, min: 0, max: 1000 },
    title: { type: String, trim: true, maxlength: 255, default: null },
    start_date: { type: Date, default: null },
    end_date: { type: Date, default: null },
    episode_count: { type: Number, min: 0, default: null },
  },
  tableOptions('anime_seasons'),
);
animeSeasonSchema.index({ anime_id: 1, season_number: 1 }, { unique: true });
export const AnimeSeason = model<IAnimeSeason>('AnimeSeason', animeSeasonSchema);

export interface IAnimeEpisode {
  _id: string;
  anime_season_id: string;
  /** Denormalised from the season so catalogue/progress queries need one lookup. */
  anime_id: string;
  episode_number: number;
  title: string | null;
  synopsis: string | null;
  duration_seconds: number | null;
  air_date: Date | null;
  thumbnail_media_id: string | null;
  is_published: boolean;
  /** Skip markers (seconds from the start). Added for intro/outro skip. */
  intro_start_seconds: number | null;
  intro_end_seconds: number | null;
  outro_start_seconds: number | null;
  outro_end_seconds: number | null;
  created_at: Date;
  updated_at: Date;
}

/** 3.4 anime_episodes. Unique (anime_season_id, episode_number): no duplicate episodes. */
const animeEpisodeSchema = new Schema<IAnimeEpisode>(
  {
    _id: uuidId,
    anime_season_id: ref('AnimeSeason'),
    anime_id: ref('Anime'),
    episode_number: { type: Number, required: true, min: 0, max: 9999.99 },
    title: { type: String, trim: true, maxlength: 255, default: null },
    synopsis: { type: String, maxlength: 10_000, default: null },
    duration_seconds: { type: Number, min: 0, default: null },
    air_date: { type: Date, default: null },
    thumbnail_media_id: ref('MediaAsset', false),
    is_published: { type: Boolean, required: true, default: false },
    intro_start_seconds: { type: Number, min: 0, default: null },
    intro_end_seconds: { type: Number, min: 0, default: null },
    outro_start_seconds: { type: Number, min: 0, default: null },
    outro_end_seconds: { type: Number, min: 0, default: null },
  },
  tableOptions('anime_episodes'),
);
animeEpisodeSchema.index({ anime_season_id: 1, episode_number: 1 }, { unique: true });
animeEpisodeSchema.index({ anime_id: 1, is_published: 1 });
export const AnimeEpisode = model<IAnimeEpisode>('AnimeEpisode', animeEpisodeSchema);

export interface IGenre {
  _id: string;
  name: string;
  slug: string;
  description: string | null;
  created_at: Date;
}

/** 3.12 genres */
const genreSchema = new Schema<IGenre>(
  {
    _id: uuidId,
    name: { type: String, required: true, trim: true, maxlength: 100, unique: true },
    slug: { type: String, required: true, trim: true, lowercase: true, maxlength: 120, unique: true },
    description: { type: String, maxlength: 2000, default: null },
  },
  tableOptions('genres', 'created'),
);
export const Genre = model<IGenre>('Genre', genreSchema);

/** 3.13 anime_genres. Composite key (anime_id, genre_id) as a unique index. */
const animeGenreSchema = new Schema(
  { _id: uuidId, anime_id: ref('Anime'), genre_id: ref('Genre') },
  tableOptions('anime_genres', 'created'),
);
animeGenreSchema.index({ anime_id: 1, genre_id: 1 }, { unique: true });
export const AnimeGenre = model('AnimeGenre', animeGenreSchema);

export interface IAnimeTranslation {
  _id: string;
  anime_id: string;
  language_code: string;
  title: string;
  synopsis: string | null;
}

/** 3.15 anime_translations. Unique (anime_id, language_code). */
const animeTranslationSchema = new Schema<IAnimeTranslation>(
  {
    _id: uuidId,
    anime_id: ref('Anime'),
    language_code: { type: String, required: true, lowercase: true, maxlength: 10 },
    title: { type: String, required: true, trim: true, maxlength: 255 },
    synopsis: { type: String, maxlength: 20_000, default: null },
  },
  tableOptions('anime_translations'),
);
animeTranslationSchema.index({ anime_id: 1, language_code: 1 }, { unique: true });
animeTranslationSchema.index({ title: 'text' }, { default_language: 'none' });
export const AnimeTranslation = model<IAnimeTranslation>('AnimeTranslation', animeTranslationSchema);

/** 20.2 anime_episode_translations. Unique (episode_id, language_code). */
const episodeTranslationSchema = new Schema(
  {
    _id: uuidId,
    episode_id: ref('AnimeEpisode'),
    language_code: { type: String, required: true, lowercase: true, maxlength: 10 },
    title: { type: String, trim: true, maxlength: 255, default: null },
    synopsis: { type: String, maxlength: 10_000, default: null },
  },
  tableOptions('anime_episode_translations', 'created'),
);
episodeTranslationSchema.index({ episode_id: 1, language_code: 1 }, { unique: true });
export const AnimeEpisodeTranslation = model('AnimeEpisodeTranslation', episodeTranslationSchema);

export const animeModels = [Anime, AnimeSeason, AnimeEpisode, Genre, AnimeGenre, AnimeTranslation, AnimeEpisodeTranslation, ...castModels];
export * from './cast';
