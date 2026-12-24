// Managing manga: details, cover, and chapters sent page by page.
import { AppError, notFound } from '../../../common/errors';
import { normalizeTitle } from '../../../common/titles';
import { Manga, MangaChapter, MangaPage, MangaReading, type IManga, type IMangaChapter } from '../Models';
import { deletePictures, isCover, pictureUrl, storePage } from './pictures';

export const MAX_PAGES = 600;

export interface MangaInput {
  title: string;
  titleAr?: string | null;
  author?: string | null;
  synopsis?: string | null;
  synopsisAr?: string | null;
  genres?: IManga['genres'];
  status?: IManga['status'];
  year?: number | null;
  chapterCount?: number;
  direction?: IManga['reading_direction'];
  coverId?: string | null;
  isPublished?: boolean;
}
const COLUMN: Record<keyof MangaInput, keyof IManga> = {
  title: 'title', titleAr: 'title_ar', author: 'author', synopsis: 'synopsis', synopsisAr: 'synopsis_ar', genres: 'genres', status: 'status',
  year: 'year', chapterCount: 'chapter_count', direction: 'reading_direction', coverId: 'cover_media_id', isPublished: 'is_published',
};
const columns = (input: Partial<MangaInput>) => Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined).map(([k, v]) => [COLUMN[k as keyof MangaInput], v === '' ? null : v]));

const row = (m: IManga, apiBase: string) => ({
  id: m._id, title: m.title, titleAr: m.title_ar, author: m.author, synopsis: m.synopsis, synopsisAr: m.synopsis_ar, genres: m.genres, status: m.status,
  year: m.year, chapterCount: m.chapter_count, direction: m.reading_direction, coverId: m.cover_media_id, coverUrl: pictureUrl(m.cover_media_id, apiBase),
  isPublished: m.is_published, readyChapters: m.ready_count, readers: m.reader_count, lastChapterAt: m.last_chapter_at, createdAt: m.created_at,
});

export async function adminList(q: { q?: string; page: number; limit: number }, apiBase: string) {
  const key = normalizeTitle(q.q ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const filter = key ? { search_keys: { $regex: key } } : {};
  const [rows, total] = await Promise.all([Manga.find(filter).sort({ created_at: -1, _id: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean<IManga[]>(), Manga.countDocuments(filter)]);
  return { items: rows.map((m) => row(m, apiBase)), total, page: q.page, limit: q.limit };
}

const mangaOf = async (id: string) => {
  const m = await Manga.findById(id);
  if (!m) throw notFound('Manga');
  return m;
};
const chapterOf = async (id: string) => {
  const c = await MangaChapter.findById(id).lean<IMangaChapter>();
  if (!c) throw notFound('Chapter');
  return c;
};

export async function adminManga(id: string, apiBase: string) {
  const m = await mangaOf(id);
  const chapters = await MangaChapter.find({ manga_id: id }).sort({ number: 1 }).lean<IMangaChapter[]>();
  const sent = new Map((await MangaPage.aggregate<{ _id: string; n: number }>([{ $match: { upload_id: { $in: chapters.flatMap((c) => (c.draft ? [c.draft.id] : [])) } } }, { $group: { _id: '$upload_id', n: { $sum: 1 } } }])).map((r) => [r._id, r.n]));
  return {
    ...row(m.toObject(), apiBase),
    chapters: chapters.map((c) => ({
      id: c._id, number: c.number, title: c.title, pageCount: c.page_count, isReady: !!c.live_upload_id, publishedAt: c.published_at,
      unfinished: c.draft ? { sent: sent.get(c.draft.id) ?? 0, pageCount: c.draft.page_count } : null,
    })),
  };
}

async function assertCover(id: string | null | undefined) {
  if (id && !(await isCover(id))) throw new AppError('VALIDATION_FAILED', 'Upload the cover again.', { field: 'coverId' });
}

export async function createManga(input: MangaInput, adminId: string) {
  await assertCover(input.coverId);
  return Manga.create({ ...columns(input), rights_confirmed_by: adminId, rights_confirmed_at: new Date() });
}

export async function updateManga(id: string, input: Partial<MangaInput>) {
  const m = await mangaOf(id);
  await assertCover(input.coverId);
  const before = m.cover_media_id;
  await m.set(columns(input)).save();
  if (before && before !== m.cover_media_id) await deletePictures([before]);
  return m;
}

/** Keeps the manga's own count of readable chapters and the date of the newest. */
async function refreshCounts(mangaId: string) {
  const live = { manga_id: mangaId, live_upload_id: { $ne: null } };
  const [n, last] = await Promise.all([MangaChapter.countDocuments(live), MangaChapter.findOne(live, { published_at: 1 }).sort({ published_at: -1 }).lean()]);
  await Manga.updateOne({ _id: mangaId }, { $set: { ready_count: n, last_chapter_at: last?.published_at ?? null } });
}

async function deletePages(filter: Record<string, unknown>) {
  const pages = await MangaPage.find(filter, { media_id: 1 }).lean();
  await MangaPage.deleteMany({ _id: { $in: pages.map((p) => p._id) } });
  await deletePictures(pages.map((p) => p.media_id));
  return pages.length;
}

/**
 * Starts sending a chapter. The same file again (after a reload or a lost
 * connection) carries on: `have` lists the pages that already arrived.
 */
export async function startUpload(mangaId: string, input: { number: number; title?: string | null; pageCount: number; fileKey: string }) {
  await mangaOf(mangaId);
  const key = { manga_id: mangaId, number: input.number };
  const named = input.title === undefined ? {} : { title: input.title || null };
  const upsert = () => MangaChapter.findOneAndUpdate(key, { $set: named, $setOnInsert: { page_count: 0 } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }).lean<IMangaChapter>();
  const chapter = (await upsert().catch((e) => ((e as { code?: number }).code === 11000 ? upsert() : Promise.reject(e))))!;
  if (chapter.draft && chapter.draft.file_key === input.fileKey && chapter.draft.page_count === input.pageCount) {
    const have = await MangaPage.find({ upload_id: chapter.draft.id }, { number: 1 }).lean();
    return { chapterId: chapter._id, uploadId: chapter.draft.id, have: have.map((p) => p.number) };
  }
  const id = crypto.randomUUID();
  await MangaChapter.updateOne({ _id: chapter._id }, { $set: { draft: { id, page_count: input.pageCount, file_key: input.fileKey, started_at: new Date() } } });
  if (chapter.draft) await deletePages({ upload_id: chapter.draft.id });
  return { chapterId: chapter._id, uploadId: id, have: [] };
}

const stopped = () => new AppError('CONFLICT', 'This upload was replaced by a newer one or cancelled.');

export async function savePage(chapterId: string, uploadId: string, page: { number: number; width: number; height: number; bytes: Uint8Array }, adminId: string) {
  const c = await chapterOf(chapterId);
  if (c.draft?.id !== uploadId) throw stopped();
  if (page.number > c.draft.page_count) throw new AppError('VALIDATION_FAILED', `This chapter has ${c.draft.page_count} pages.`, { field: 'number' });
  const media = await storePage(adminId, chapterId, page.bytes);
  const put = () =>
    MangaPage.findOneAndUpdate({ upload_id: uploadId, number: page.number }, { $set: { media_id: media, width: page.width, height: page.height }, $setOnInsert: { chapter_id: chapterId } }, { upsert: true, returnDocument: 'before' }).lean();
  const before = await put().catch((e) => ((e as { code?: number }).code === 11000 ? put() : Promise.reject(e)));
  if (before) await deletePictures([before.media_id]);
  // Cancelled while the picture was on its way: leave nothing behind.
  if (!(await MangaChapter.exists({ _id: chapterId, $or: [{ 'draft.id': uploadId }, { live_upload_id: uploadId }] }))) {
    await deletePages({ upload_id: uploadId });
    throw stopped();
  }
}

/** Every page arrived: people see the new pages from now on. */
export async function finishUpload(chapterId: string, uploadId: string) {
  const c = await chapterOf(chapterId);
  if (c.live_upload_id === uploadId) return c;
  if (c.draft?.id !== uploadId) throw stopped();
  const have = new Set((await MangaPage.find({ upload_id: uploadId }, { number: 1 }).lean()).map((p) => p.number));
  const missing = Array.from({ length: c.draft.page_count }, (_, i) => i + 1).filter((n) => !have.has(n));
  if (missing.length) throw new AppError('CONFLICT', `${missing.length} pages did not arrive.`, { details: { missing } });
  const after = await MangaChapter.findOneAndUpdate(
    { _id: chapterId, 'draft.id': uploadId },
    // A replaced PDF is a correction, not a new chapter: the date stays.
    { $set: { live_upload_id: uploadId, page_count: c.draft.page_count, draft: null, published_at: c.published_at ?? new Date() } },
    { returnDocument: 'after' },
  ).lean<IMangaChapter>();
  if (!after) throw stopped();
  await refreshCounts(c.manga_id);
  if (c.live_upload_id) await deletePages({ upload_id: c.live_upload_id });
  return after;
}

/** Drops an unfinished upload. A chapter that never had pages goes with it. */
export async function cancelUpload(chapterId: string) {
  const c = await chapterOf(chapterId);
  if (c.live_upload_id) await MangaChapter.updateOne({ _id: chapterId }, { $set: { draft: null } });
  else await MangaChapter.deleteOne({ _id: chapterId });
  if (c.draft) await deletePages({ upload_id: c.draft.id });
  return c;
}

export async function updateChapter(chapterId: string, input: { number?: number; title?: string | null }) {
  await chapterOf(chapterId);
  try {
    return (await MangaChapter.findByIdAndUpdate(chapterId, { $set: { ...(input.number === undefined ? {} : { number: input.number }), ...(input.title === undefined ? {} : { title: input.title || null }) } }, { returnDocument: 'after', runValidators: true }).lean<IMangaChapter>())!;
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw new AppError('CONFLICT', `This manga already has a chapter ${input.number}.`, { field: 'number' });
    throw e;
  }
}

/** Chapter and page pictures, gone from storage too. */
export async function deleteChapter(chapterId: string) {
  const c = await chapterOf(chapterId);
  await MangaChapter.deleteOne({ _id: chapterId });
  await refreshCounts(c.manga_id);
  await MangaReading.updateMany({ manga_id: c.manga_id }, { $pull: { finished_chapter_ids: chapterId } });
  return { chapter: c, pages: await deletePages({ chapter_id: chapterId }) };
}

export async function deleteManga(id: string) {
  const m = await mangaOf(id);
  const chapters = (await MangaChapter.find({ manga_id: id }, { _id: 1 }).lean()).map((c) => c._id);
  await Manga.deleteOne({ _id: id });
  await MangaChapter.deleteMany({ manga_id: id });
  await MangaReading.deleteMany({ manga_id: id });
  const pages = await deletePages({ chapter_id: { $in: chapters } });
  if (m.cover_media_id) await deletePictures([m.cover_media_id]);
  return { title: m.title, chapters: chapters.length, pages };
}
