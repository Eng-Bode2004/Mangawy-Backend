import express, { Router, type Request } from 'express';
import { z } from 'zod';
import { AppError, notFound } from '../../../common/errors';
import { apiBaseOf } from '../../../common/http';
import { auth, authenticate } from '../../Identity_Services/Middleware/authenticate';
import { authorize, requireAdminSession } from '../../Identity_Services/Middleware/authorize';
import { rateLimit } from '../../Identity_Services/Middleware/rateLimit';
import { validate } from '../../Identity_Services/Middleware/validate';
import { audit } from '../../Identity_Services/Services/audit';
import { GENRE_KEYS, MANGA_STATUSES, READING_DIRECTIONS } from '../Models';
import * as admin from '../Services/admin';
import { MAX_IMAGE_BYTES, pictureUrl, readPicture, uploadCover } from '../Services/pictures';
import * as reading from '../Services/reading';

const uuid = z.uuid();
const id = z.object({ id: uuid });
const lang = z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/).default('ar');
const langQuery = z.object({ lang });
const param = (req: Request, name = 'id') => req.params[name] as string;
const who = (req: Request) => auth(req).userId;
const picture = express.raw({ type: () => true, limit: MAX_IMAGE_BYTES });
const bytesOf = (req: Request) => {
  if (!Buffer.isBuffer(req.body)) throw new AppError('VALIDATION_FAILED', 'Send the picture file itself.', { field: 'image' });
  return req.body;
};

/** Manga for readers. Mounted under /api/v1. */
export function mangaRouter() {
  const r = Router();
  // Covers and pages. The address never changes what it shows, so it is kept for good.
  r.get('/media/public/manga/:id', validate({ params: id }), async (req, res) => {
    const img = await readPicture(param(req));
    if (!img) throw notFound('Picture');
    res.set({ 'Content-Type': img.mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff' });
    res.end(img.bytes);
  });

  const open = rateLimit({ name: 'manga', windowMs: 60_000, max: 240 });
  r.get(
    '/manga',
    open,
    validate({
      query: z.object({
        q: z.string().trim().min(1).max(100).optional(),
        genre: z.enum(GENRE_KEYS).optional(),
        status: z.enum(MANGA_STATUSES).optional(),
        sort: z.enum(['latest', 'popular', 'title']).default('latest'),
        page: z.coerce.number().int().min(1).max(1000).default(1),
        limit: z.coerce.number().int().min(1).max(60).default(30),
        lang,
      }),
    }),
    async (req, res) => res.json(await reading.listManga(res.locals.query, apiBaseOf(req))),
  );
  r.get('/manga/genres', open, validate({ query: langQuery }), (_req, res) => void res.json({ items: reading.genreList(res.locals.query.lang) }));

  const mine = rateLimit({ name: 'manga-reading', windowMs: 60_000, max: 180, keyBy: (req) => req.auth?.userId ?? req.ip ?? '' });
  r.get('/manga/reading', authenticate, mine, validate({ query: langQuery }), async (req, res) => res.json({ items: await reading.readingHistory(who(req), res.locals.query.lang, apiBaseOf(req)) }));
  r.get('/manga/chapters/:id', authenticate, mine, validate({ params: id, query: langQuery }), async (req, res) => res.json(await reading.chapterPages(param(req), who(req), res.locals.query.lang, apiBaseOf(req))));
  r.put('/manga/chapters/:id/reading', authenticate, mine, validate({ params: id, body: z.object({ page: z.number().int().min(1).max(10_000) }) }), async (req, res) => res.json(await reading.saveReading(who(req), param(req), req.body.page)));
  r.get('/manga/:id', open, validate({ params: id, query: langQuery }), async (req, res) => res.json(await reading.mangaDetails(param(req), res.locals.query.lang, apiBaseOf(req))));
  r.get('/manga/:id/reading', authenticate, mine, validate({ params: id }), async (req, res) => res.json(await reading.readingOf(who(req), param(req))));

  r.use('/admin/manga', adminRoutes());
  return r;
}

const text = (max: number) => z.string().trim().max(max).nullable().optional();
const mangaBody = z.object({
  title: z.string().trim().min(1, 'Write the title.').max(255),
  titleAr: text(255),
  author: text(255),
  synopsis: text(20_000),
  synopsisAr: text(20_000),
  genres: z.array(z.enum(GENRE_KEYS)).max(GENRE_KEYS.length).transform((l) => [...new Set(l)]).optional(),
  status: z.enum(MANGA_STATUSES).optional(),
  year: z.number().int().min(1900).max(2200).nullable().optional(),
  chapterCount: z.number().int().min(0).max(5000).optional(),
  direction: z.enum(READING_DIRECTIONS).optional(),
  coverId: uuid.nullable().optional(),
  isPublished: z.boolean().optional(),
});
const number = z.number().min(0).max(9999.99).refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, { message: 'Use up to two decimals, like 10.5.' });

function adminRoutes() {
  const r = Router();
  r.use(authenticate, requireAdminSession, authorize('admin:access'), authorize('catalog:manage'));

  r.get('/', validate({ query: z.object({ q: z.string().trim().max(100).optional(), page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(24) }) }), async (req, res) =>
    res.json(await admin.adminList(res.locals.query, apiBaseOf(req))),
  );
  r.post('/covers', picture, async (req, res) => {
    const coverId = await uploadCover(who(req), bytesOf(req));
    res.status(201).json({ id: coverId, url: pictureUrl(coverId, apiBaseOf(req)) });
  });
  r.post('/', validate({ body: mangaBody.extend({ confirmRights: z.literal(true, 'Confirm that you have the right to publish this manga.') }) }), async (req, res) => {
    const { confirmRights: _, ...input } = req.body;
    const m = await admin.createManga(input, who(req));
    await audit(req, { action: 'manga.create', targetType: 'manga', targetId: m._id, details: { title: m.title, rightsConfirmed: true } });
    res.status(201).json(await admin.adminManga(m._id, apiBaseOf(req)));
  });
  r.get('/:id', validate({ params: id }), async (req, res) => res.json(await admin.adminManga(param(req), apiBaseOf(req))));
  r.patch('/:id', validate({ params: id, body: mangaBody.partial() }), async (req, res) => {
    const m = await admin.updateManga(param(req), req.body);
    await audit(req, { action: 'manga.update', targetType: 'manga', targetId: m._id, details: { title: m.title, fields: Object.keys(req.body) } });
    res.json(await admin.adminManga(m._id, apiBaseOf(req)));
  });
  r.delete('/:id', validate({ params: id }), async (req, res) => {
    const out = await admin.deleteManga(param(req));
    await audit(req, { action: 'manga.delete', targetType: 'manga', targetId: param(req), details: out });
    res.json(out);
  });

  // A chapter: start, send each page's picture, finish.
  r.post(
    '/:id/chapters',
    validate({ params: id, body: z.object({ number, title: text(255), pageCount: z.number().int().min(1).max(admin.MAX_PAGES, `A chapter can have up to ${admin.MAX_PAGES} pages.`), fileKey: z.string().trim().min(1).max(400) }) }),
    async (req, res) => res.status(201).json(await admin.startUpload(param(req), req.body)),
  );
  const upload = z.object({ id: uuid, uploadId: uuid });
  const side = z.coerce.number().int().min(1).max(20_000);
  r.put('/chapters/:id/uploads/:uploadId/pages/:number', validate({ params: upload.extend({ number: z.coerce.number().int().min(1) }), query: z.object({ width: side, height: side }) }), picture, async (req, res) => {
    await admin.savePage(param(req), param(req, 'uploadId'), { number: Number(param(req, 'number')), ...res.locals.query, bytes: bytesOf(req) }, who(req));
    res.status(204).end();
  });
  r.post('/chapters/:id/uploads/:uploadId/finish', validate({ params: upload }), async (req, res) => {
    const c = await admin.finishUpload(param(req), param(req, 'uploadId'));
    await audit(req, { action: 'manga.chapter_publish', targetType: 'manga_chapter', targetId: c._id, details: { manga: c.manga_id, number: c.number, pages: c.page_count } });
    res.json({ id: c._id, number: c.number, pageCount: c.page_count });
  });
  r.delete('/chapters/:id/uploads', validate({ params: id }), async (req, res) => {
    await admin.cancelUpload(param(req));
    res.json({ cancelled: true });
  });
  r.patch('/chapters/:id', validate({ params: id, body: z.object({ number: number.optional(), title: text(255) }) }), async (req, res) => {
    const c = await admin.updateChapter(param(req), req.body);
    await audit(req, { action: 'manga.chapter_update', targetType: 'manga_chapter', targetId: c._id, details: { manga: c.manga_id, number: c.number } });
    res.json({ id: c._id, number: c.number, title: c.title });
  });
  r.delete('/chapters/:id', validate({ params: id }), async (req, res) => {
    const { chapter, pages } = await admin.deleteChapter(param(req));
    await audit(req, { action: 'manga.chapter_delete', targetType: 'manga_chapter', targetId: chapter._id, details: { manga: chapter.manga_id, number: chapter.number, pages } });
    res.json({ deleted: true, pages });
  });
  return r;
}
