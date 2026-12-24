// What readers see: the list, a manga with its chapters, a chapter's pages,
// and where each person stopped.
import { notFound } from '../../../common/errors';
import { normalizeTitle } from '../../../common/titles';
import { Manga, MANGA_GENRES, MangaChapter, MangaPage, MangaReading, type IManga, type MangaGenre } from '../Models';
import { pictureUrl } from './pictures';

const NEW_FOR_MS = 7 * 86_400_000;
const label = (g: MangaGenre, lang: string) => ({ key: g, name: MANGA_GENRES[g][lang === 'ar' ? 'ar' : 'en'] });
export const genreList = (lang: string) => (Object.keys(MANGA_GENRES) as MangaGenre[]).map((g) => label(g, lang));

export function card(m: IManga, lang: string, apiBase: string) {
  const arabic = lang === 'ar' && m.title_ar;
  return {
    id: m._id,
    title: arabic ? m.title_ar! : m.title,
    otherTitle: arabic ? m.title : m.title_ar,
    author: m.author,
    coverUrl: pictureUrl(m.cover_media_id, apiBase),
    genres: m.genres.map((g) => label(g, lang)),
    status: m.status,
    year: m.year,
    chapterCount: Math.max(m.chapter_count, m.ready_count),
    readyChapters: m.ready_count,
    isNew: !!m.last_chapter_at && Date.now() - m.last_chapter_at.getTime() < NEW_FOR_MS,
    updatedAt: m.last_chapter_at,
  };
}

const SORTS = {
  latest: { last_chapter_at: -1, created_at: -1, _id: 1 },
  popular: { reader_count: -1, last_chapter_at: -1, _id: 1 },
  title: { title: 1, _id: 1 },
} as const;
export type MangaSort = keyof typeof SORTS;

export async function listManga(q: { q?: string; genre?: MangaGenre; status?: IManga['status']; sort: MangaSort; page: number; limit: number; lang: string }, apiBase: string) {
  const key = normalizeTitle(q.q ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A search with only signs in it finds nothing, rather than everything.
  if (q.q && !key) return { items: [], total: 0, page: q.page, limit: q.limit };
  const filter = { is_published: true, ...(q.genre ? { genres: q.genre } : {}), ...(q.status ? { status: q.status } : {}), ...(key ? { search_keys: { $regex: key } } : {}) };
  const [rows, total] = await Promise.all([
    Manga.find(filter).sort(SORTS[q.sort]).skip((q.page - 1) * q.limit).limit(q.limit).lean<IManga[]>(),
    Manga.countDocuments(filter),
  ]);
  return { items: rows.map((m) => card(m, q.lang, apiBase)), total, page: q.page, limit: q.limit };
}

const published = async (id: string) => {
  const m = await Manga.findOne({ _id: id, is_published: true }).lean<IManga>();
  if (!m) throw notFound('Manga');
  return m;
};
/** The chapters that can be read, first to last. */
const readable = (mangaId: string) => MangaChapter.find({ manga_id: mangaId, live_upload_id: { $ne: null } }).sort({ number: 1 }).lean();

export async function mangaDetails(id: string, lang: string, apiBase: string) {
  const m = await published(id);
  const chapters = await readable(id);
  return {
    ...card(m, lang, apiBase),
    synopsis: (lang === 'ar' ? (m.synopsis_ar ?? m.synopsis) : (m.synopsis ?? m.synopsis_ar)) ?? '',
    direction: m.reading_direction,
    chapters: chapters.map((c) => ({ id: c._id, number: c.number, title: c.title, pageCount: c.page_count, publishedAt: c.published_at, isNew: !!c.published_at && Date.now() - c.published_at.getTime() < NEW_FOR_MS })),
  };
}

export async function chapterPages(chapterId: string, userId: string, lang: string, apiBase: string) {
  const c = await MangaChapter.findOne({ _id: chapterId, live_upload_id: { $ne: null } }).lean();
  if (!c) throw notFound('Chapter');
  const m = await published(c.manga_id);
  const [pages, chapters, reading] = await Promise.all([
    MangaPage.find({ upload_id: c.live_upload_id! }).sort({ number: 1 }).lean(),
    readable(m._id),
    MangaReading.findOne({ user_id: userId, manga_id: m._id }).lean(),
  ]);
  const at = chapters.findIndex((x) => x._id === c._id);
  const near = (x?: (typeof chapters)[number]) => (x ? { id: x._id, number: x.number } : null);
  return {
    id: c._id,
    number: c.number,
    title: c.title,
    manga: { id: m._id, title: card(m, lang, apiBase).title, coverUrl: pictureUrl(m.cover_media_id, apiBase), direction: m.reading_direction },
    pages: pages.map((p) => ({ number: p.number, url: pictureUrl(p.media_id, apiBase)!, width: p.width, height: p.height })),
    previous: near(chapters[at - 1]),
    next: near(chapters[at + 1]),
    resumePage: reading?.chapter_id === c._id && !reading.finished_chapter_ids.includes(c._id) ? Math.min(reading.page, c.page_count) : 1,
  };
}

/** Remembers the page; the last page also marks the chapter as read. */
export async function saveReading(userId: string, chapterId: string, page: number) {
  const c = await MangaChapter.findOne({ _id: chapterId, live_upload_id: { $ne: null } }).lean();
  if (!c) throw notFound('Chapter');
  await published(c.manga_id);
  const at = Math.min(page, c.page_count);
  const finished = at === c.page_count;
  const write = () =>
    MangaReading.updateOne(
      { user_id: userId, manga_id: c.manga_id },
      { $set: { chapter_id: c._id, page: at, read_at: new Date() }, ...(finished ? { $addToSet: { finished_chapter_ids: c._id } } : {}) },
      { upsert: true },
    );
  // Two saves at once can both try to add the first row; the second then updates it.
  const r = await write().catch((e) => ((e as { code?: number }).code === 11000 ? write() : Promise.reject(e)));
  if (r.upsertedCount) await Manga.updateOne({ _id: c.manga_id }, { $inc: { reader_count: 1 } }, { timestamps: false });
  return { page: at, finished };
}

export async function readingOf(userId: string, mangaId: string) {
  const r = await MangaReading.findOne({ user_id: userId, manga_id: mangaId }).lean();
  return { chapterId: r?.chapter_id ?? null, page: r?.page ?? null, finishedChapterIds: r?.finished_chapter_ids ?? [] };
}

/** Manga the person opened, the latest first. */
export async function readingHistory(userId: string, lang: string, apiBase: string) {
  const rows = await MangaReading.find({ user_id: userId }).sort({ read_at: -1 }).limit(60).lean();
  const [manga, chapters] = await Promise.all([
    Manga.find({ _id: { $in: rows.map((r) => r.manga_id) }, is_published: true }).lean<IManga[]>(),
    MangaChapter.find({ _id: { $in: rows.map((r) => r.chapter_id) } }, { number: 1, page_count: 1, live_upload_id: 1 }).lean(),
  ]);
  const byId = new Map(manga.map((m) => [m._id, m]));
  const chapter = new Map(chapters.map((c) => [c._id, c]));
  return rows.flatMap((r) => {
    const m = byId.get(r.manga_id);
    const c = chapter.get(r.chapter_id);
    if (!m) return [];
    return [{ manga: card(m, lang, apiBase), chapter: c?.live_upload_id ? { id: c._id, number: c.number, pageCount: c.page_count } : null, page: r.page, finishedChapters: r.finished_chapter_ids.length, readAt: r.read_at }];
  });
}
