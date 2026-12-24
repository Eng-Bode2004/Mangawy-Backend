// Manga module: titles, chapters and their pages. An admin uploads a chapter
// as a PDF; the dashboard splits it into page pictures and sends those here.
import { Schema, model } from 'mongoose';
import { normalizeTitle } from '../../../common/titles';
import { ref, tableOptions, uuidId } from '../../Identity_Services/Models/shared';

export const MANGA_STATUSES = ['ONGOING', 'COMPLETED', 'HIATUS'] as const;
/** RTL: pages turn like a Japanese or Arabic book. LTR: like an English one. */
export const READING_DIRECTIONS = ['RTL', 'LTR'] as const;
export const MANGA_GENRES = {
  action: { en: 'Action', ar: 'أكشن' },
  adventure: { en: 'Adventure', ar: 'مغامرة' },
  comedy: { en: 'Comedy', ar: 'كوميدي' },
  drama: { en: 'Drama', ar: 'دراما' },
  fantasy: { en: 'Fantasy', ar: 'فانتازيا' },
  historical: { en: 'Historical', ar: 'تاريخي' },
  horror: { en: 'Horror', ar: 'رعب' },
  mystery: { en: 'Mystery', ar: 'غموض' },
  psychological: { en: 'Psychological', ar: 'نفسي' },
  romance: { en: 'Romance', ar: 'رومانسي' },
  school: { en: 'School', ar: 'مدرسي' },
  scifi: { en: 'Sci-fi', ar: 'خيال علمي' },
  sliceoflife: { en: 'Slice of life', ar: 'شريحة من الحياة' },
  sports: { en: 'Sports', ar: 'رياضة' },
  supernatural: { en: 'Supernatural', ar: 'خارق للطبيعة' },
} as const;
export type MangaGenre = keyof typeof MANGA_GENRES;
export const GENRE_KEYS = Object.keys(MANGA_GENRES) as [MangaGenre, ...MangaGenre[]];

export interface IManga {
  _id: string;
  title: string;
  title_ar: string | null;
  author: string | null;
  synopsis: string | null;
  synopsis_ar: string | null;
  genres: MangaGenre[];
  status: (typeof MANGA_STATUSES)[number];
  year: number | null;
  /** How many chapters the manga has; not all of them need to be uploaded. */
  chapter_count: number;
  reading_direction: (typeof READING_DIRECTIONS)[number];
  cover_media_id: string | null;
  is_published: boolean;
  /** Titles and author, normalised, for searching. */
  search_keys: string[];
  /** Chapters that can be read now, and when the last one came out. */
  ready_count: number;
  last_chapter_at: Date | null;
  /** People who opened a chapter. */
  reader_count: number;
  /** Who confirmed that Mangawy may publish it. */
  rights_confirmed_by: string;
  rights_confirmed_at: Date;
  created_at: Date;
  updated_at: Date;
}
const mangaSchema = new Schema<IManga>(
  {
    _id: uuidId,
    title: { type: String, required: true, trim: true, maxlength: 255 },
    title_ar: { type: String, trim: true, maxlength: 255, default: null },
    author: { type: String, trim: true, maxlength: 255, default: null },
    synopsis: { type: String, maxlength: 20_000, default: null },
    synopsis_ar: { type: String, maxlength: 20_000, default: null },
    genres: { type: [String], enum: GENRE_KEYS, default: [], index: true },
    status: { type: String, enum: MANGA_STATUSES, required: true, default: 'ONGOING' },
    year: { type: Number, min: 1900, max: 2200, default: null },
    chapter_count: { type: Number, required: true, min: 0, max: 5000, default: 0 },
    reading_direction: { type: String, enum: READING_DIRECTIONS, required: true, default: 'RTL' },
    cover_media_id: ref('MediaAsset', false),
    is_published: { type: Boolean, required: true, default: true },
    search_keys: { type: [String], default: [] },
    ready_count: { type: Number, required: true, min: 0, default: 0 },
    last_chapter_at: { type: Date, default: null },
    reader_count: { type: Number, required: true, min: 0, default: 0 },
    rights_confirmed_by: { type: String, required: true },
    rights_confirmed_at: { type: Date, required: true },
  },
  tableOptions('manga'),
);
mangaSchema.index({ is_published: 1, last_chapter_at: -1 });
mangaSchema.pre('save', function () {
  this.search_keys = [this.title, this.title_ar, this.author].map((s) => normalizeTitle(s ?? '')).filter(Boolean);
});
export const Manga = model<IManga>('Manga', mangaSchema);

export interface IMangaChapter {
  _id: string;
  manga_id: string;
  number: number;
  title: string | null;
  /** The pages people read. null: nothing can be read yet. */
  live_upload_id: string | null;
  page_count: number;
  published_at: Date | null;
  /** An upload under way. The live pages stay until it is complete. */
  draft: { id: string; page_count: number; file_key: string; started_at: Date } | null;
  created_at: Date;
  updated_at: Date;
}
/** Unique (manga_id, number). */
const chapterSchema = new Schema<IMangaChapter>(
  {
    _id: uuidId,
    manga_id: ref('Manga'),
    number: { type: Number, required: true, min: 0, max: 9999.99 },
    title: { type: String, trim: true, maxlength: 255, default: null },
    live_upload_id: { type: String, default: null },
    page_count: { type: Number, required: true, min: 0, default: 0 },
    published_at: { type: Date, default: null },
    draft: {
      type: new Schema({ id: String, page_count: Number, file_key: String, started_at: Date }, { _id: false, id: false }),
      default: null,
    },
  },
  tableOptions('manga_chapters'),
);
chapterSchema.index({ manga_id: 1, number: 1 }, { unique: true });
export const MangaChapter = model<IMangaChapter>('MangaChapter', chapterSchema);

export interface IMangaPage {
  _id: string;
  chapter_id: string;
  upload_id: string;
  number: number;
  media_id: string;
  width: number;
  height: number;
}
/** Unique (upload_id, number). */
const pageSchema = new Schema<IMangaPage>(
  {
    _id: uuidId,
    chapter_id: ref('MangaChapter'),
    upload_id: { type: String, required: true },
    number: { type: Number, required: true, min: 1 },
    media_id: { type: String, required: true },
    width: { type: Number, required: true, min: 1 },
    height: { type: Number, required: true, min: 1 },
  },
  tableOptions('manga_pages', 'created'),
);
pageSchema.index({ upload_id: 1, number: 1 }, { unique: true });
export const MangaPage = model<IMangaPage>('MangaPage', pageSchema);

export interface IMangaReading {
  _id: string;
  user_id: string;
  manga_id: string;
  /** Where the person stopped. */
  chapter_id: string;
  page: number;
  finished_chapter_ids: string[];
  read_at: Date;
}
/** Unique (user_id, manga_id). */
const readingSchema = new Schema<IMangaReading>(
  {
    _id: uuidId,
    user_id: ref('User'),
    manga_id: ref('Manga'),
    chapter_id: { type: String, required: true },
    page: { type: Number, required: true, min: 1, default: 1 },
    finished_chapter_ids: { type: [String], default: [] },
    read_at: { type: Date, required: true },
  },
  tableOptions('manga_reading', 'none'),
);
readingSchema.index({ user_id: 1, manga_id: 1 }, { unique: true });
readingSchema.index({ user_id: 1, read_at: -1 });
export const MangaReading = model<IMangaReading>('MangaReading', readingSchema);

export const mangaModels = [Manga, MangaChapter, MangaPage, MangaReading];
