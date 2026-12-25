import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { env } from '../../../config/env';
import { AppError, notFound } from '../../../common/errors';
import { apiBaseOf } from '../../../common/http';
import type { Mailer } from '../../../infrastructure/email/mailer';
import { auth, authenticate } from '../../Identity_Services/Middleware/authenticate';
import { authorize, requireAdminSession } from '../../Identity_Services/Middleware/authorize';
import { rateLimit } from '../../Identity_Services/Middleware/rateLimit';
import { validate } from '../../Identity_Services/Middleware/validate';
import { audit } from '../../Identity_Services/Services/audit';
import * as uploads from '../../Media_Services/Services/uploads/service';
import { CREATOR_ACCENTS, CREATOR_STATUSES, LINK_KEYS, RIGHTS_KINDS, TITLE_KINDS, type ICreator } from '../Models';
import { MAX_IMAGE_BYTES, readPicture, uploadPicture } from '../Services/pictures';
import * as profile from '../Services/profile';
import { reviewTitle, type TitleAction } from '../Services/review';
import * as stats from '../Services/stats';
import * as studio from '../Services/studio';
import * as viewers from '../Services/viewers';

const uuid = z.uuid();
const id = z.object({ id: uuid });
const lang = z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/).default('ar');
const page = { page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(24) };
const days = z.coerce.number().int().min(7).max(365).default(28);
const search = z.string().trim().min(1).max(80).optional();
const picture = z.string().trim().max(500).nullish();
const text = (max: number) => z.string().trim().max(max).nullish();

const handle = z.string().trim().toLowerCase().regex(/^[a-z0-9_]{3,24}$/, 'Use 3 to 24 English letters, numbers or _.');
const profileBody = z.object({
  handle,
  name: z.string().trim().min(2, 'The studio name is too short.').max(50),
  tagline: z.string().trim().max(90).default(''),
  bio: z.string().trim().min(20, 'Tell viewers about yourself in at least 20 characters.').max(800),
  accent: z.enum(CREATOR_ACCENTS).default('orange'),
  links: z.partialRecord(z.enum(LINK_KEYS), z.url({ protocol: /^https$/, error: 'Links must start with https://' }).max(200)).default({}),
  avatar: picture,
  banner: picture,
});

const titleBody = z.object({
  title: z.string().trim().min(1, 'Give it a name.').max(120),
  titleAr: text(120),
  synopsis: z.string().trim().min(20, 'Write the story in at least 20 characters.').max(3000),
  synopsisAr: text(3000),
  genres: z.array(z.string().trim().max(100)).min(1, 'Pick at least one genre.').max(5),
  tags: z.array(z.string().trim().min(2).max(30)).max(10).default([]),
  ageRating: z.enum(studio.AGE_RATINGS).default('ALL'),
  finished: z.boolean().default(false),
  cover: picture,
  banner: picture,
});

const second = z.number().int().min(0).max(100_000).nullish();
const number = z.number().int().min(1).max(9999);
const episodeFields = {
  title: text(120),
  titleAr: text(120),
  synopsis: text(1500),
  thumbnail: picture,
  publishAt: z.coerce.date().refine((d) => d.getTime() < Date.now() + 366 * 86_400_000, 'Choose a date within a year.').nullish(),
  introStart: second,
  introEnd: second,
  outroStart: second,
  outroEnd: second,
};
const reasonText = z.string().trim().min(5, 'Tell the creator why, in a few words.').max(500);
const perHour = (name: string, max: number) => rateLimit({ name, max, windowMs: 3600_000, keyBy: (req) => req.auth?.userId ?? req.ip ?? '' });
const param = (req: Request, name = 'id') => req.params[name] as string;
const who = (req: Request) => auth(req).userId;

/** Signed in or not. A session that ended counts as not signed in. */
async function maybeSignedIn(req: Request, res: Response, next: NextFunction) {
  if (req.headers.authorization) {
    try {
      await authenticate(req, res, () => undefined);
    } catch {
      req.auth = undefined;
    }
  }
  next();
}
const viewer = (req: Request) => req.auth?.userId ?? null;

/** Creators: public pages, the studio, and the admin's review. Mounted under /api/v1. */
export function creatorRouter({ mailer }: { mailer: Mailer }) {
  const r = Router();
  r.get('/media/public/creator/:id', validate({ params: id }), async (req, res) => {
    const img = await readPicture(param(req));
    if (!img) throw notFound('Picture');
    res.set({ 'Content-Type': img.mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff' });
    res.end(img.bytes);
  });
  r.use('/creators', viewerRoutes());
  r.use('/studio', studioRoutes());
  r.use('/admin/creators', adminRoutes(mailer));
  return r;
}

function viewerRoutes() {
  const r = Router();
  r.use(rateLimit({ name: 'creators', windowMs: 60_000, max: 240 }));
  const langQuery = validate({ query: z.object({ lang }) });

  r.get('/', validate({ query: z.object({ search, ...page }) }), async (req, res) => res.json(await viewers.listCreators(res.locals.query, apiBaseOf(req))));
  r.get('/hub', langQuery, maybeSignedIn, async (req, res) => res.json(await viewers.hub(res.locals.query.lang, apiBaseOf(req), viewer(req))));
  r.get('/profile/:handle', validate({ params: z.object({ handle }), query: z.object({ lang }) }), maybeSignedIn, async (req, res) =>
    res.json(await viewers.creatorPage(param(req, 'handle'), res.locals.query.lang, apiBaseOf(req), viewer(req))),
  );
  r.get('/titles/:id', validate({ params: id }), maybeSignedIn, async (req, res) => res.json(await viewers.titleExtras(param(req), apiBaseOf(req), viewer(req))));
  r.get('/titles/:id/comments', validate({ params: id, query: z.object({ page: page.page }) }), maybeSignedIn, async (req, res) => res.json(await viewers.listComments(param(req), res.locals.query.page, viewer(req))));

  r.post('/titles/:id/comments', authenticate, perHour('creator-comment', 60), validate({ params: id, body: z.object({ text: z.string().trim().min(1).max(500) }) }), async (req, res) =>
    res.status(201).json(await viewers.addComment(who(req), param(req), req.body.text)),
  );
  r.delete('/comments/:id', authenticate, validate({ params: id }), async (req, res) => {
    await viewers.deleteComment(who(req), param(req));
    res.json({ deleted: true });
  });
  r.put('/comments/:id/pin', authenticate, validate({ params: id, body: z.object({ pinned: z.boolean() }) }), async (req, res) => {
    await viewers.pinComment(who(req), param(req), req.body.pinned);
    res.json({ pinned: req.body.pinned });
  });
  const social = perHour('creator-social', 600);
  r.put('/titles/:id/like', authenticate, social, validate({ params: id }), async (req, res) => res.json(await viewers.setLike(who(req), param(req), true)));
  r.delete('/titles/:id/like', authenticate, social, validate({ params: id }), async (req, res) => res.json(await viewers.setLike(who(req), param(req), false)));
  r.put('/:id/follow', authenticate, social, validate({ params: id }), async (req, res) => res.json(await viewers.setFollow(who(req), param(req), true)));
  r.delete('/:id/follow', authenticate, social, validate({ params: id }), async (req, res) => res.json(await viewers.setFollow(who(req), param(req), false)));
  return r;
}

/** /studio: the creator's own profile, titles, episodes and videos. */
function studioRoutes() {
  const r = Router();
  r.use(authenticate);
  // Any account can become a creator; the studio itself still needs an admin's approval.
  r.post('/join', perHour('creator-join', 10), async (req, res) => {
    await profile.becomeCreator(who(req));
    res.json({ creator: true });
  });
  r.use(authorize('studio:use'));

  r.get('/profile', async (req, res) => {
    const c = await profile.creatorOf(who(req));
    res.json({ profile: c && profile.creatorDto(c, apiBaseOf(req)), genres: await studio.studioGenres(), limits: { maxFileBytes: env.creators.maxFileBytes, chunkBytes: env.uploads.chunkBytes } });
  });
  r.put('/profile', perHour('creator-profile', 40), validate({ body: profileBody }), async (req, res) => res.json(profile.creatorDto(await profile.saveProfile(who(req), req.body), apiBaseOf(req))));
  r.get('/handle', validate({ query: z.object({ handle }) }), async (req, res) => res.json({ free: await profile.handleFree(res.locals.query.handle, who(req)) }));
  r.post('/images', perHour('creator-image', 300), express.raw({ type: () => true, limit: MAX_IMAGE_BYTES }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new AppError('VALIDATION_FAILED', 'Send the picture file itself.', { field: 'images' });
    res.status(201).json(await uploadPicture(who(req), req.body, apiBaseOf(req)));
  });

  /** Handlers that need the studio's profile. */
  const own = (run: (c: ICreator, req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
    const out = await run(await profile.ownCreator(who(req)), req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  };
  const title = (c: ICreator, req: Request, animeId: string) => studio.studioTitle(c, animeId, apiBaseOf(req));

  r.get('/overview', validate({ query: z.object({ days }) }), own(async (c, _req, res) => stats.overview(c, res.locals.query.days)));
  r.get('/titles', own(async (c, req) => ({ items: await studio.studioTitles(c, apiBaseOf(req)) })));
  r.post('/titles', perHour('creator-title', 40), validate({ body: titleBody.extend({ kind: z.enum(TITLE_KINDS) }) }), own(async (c, req, res) => {
    const { kind, ...input } = req.body;
    res.status(201).json(await title(c, req, await studio.createTitle(c, kind, input)));
  }));
  r.get('/titles/:id', validate({ params: id }), own((c, req) => title(c, req, param(req))));
  r.put('/titles/:id', validate({ params: id, body: titleBody }), own(async (c, req) => {
    await studio.updateTitle(c, param(req), req.body);
    return title(c, req, param(req));
  }));
  r.delete('/titles/:id', validate({ params: id }), own((c, req) => studio.deleteTitle(c, param(req))));
  r.post('/titles/:id/submit', validate({ params: id, body: z.object({ rights: z.object({ kind: z.enum(RIGHTS_KINDS), note: z.string().trim().max(500).default(''), confirmed: z.literal(true, 'Confirm that you may publish this work.') }).refine((v) => v.kind === 'original' || v.note.length >= 5, { message: 'Say where the permission comes from.', path: ['note'] }) }) }), own(async (c, req) => {
    const out = await studio.submitTitle(c, param(req), { kind: req.body.rights.kind, note: req.body.rights.note });
    return { ...out, title: await title(c, req, param(req)) };
  }));
  r.put('/titles/:id/paused', validate({ params: id, body: z.object({ paused: z.boolean() }) }), own(async (c, req) => {
    await studio.setPaused(c, param(req), req.body.paused);
    return title(c, req, param(req));
  }));

  r.post('/titles/:id/episodes', validate({ params: id, body: z.object({ ...episodeFields, seasonNumber: z.number().int().min(1).max(50).default(1), number: number.optional() }) }), own(async (c, req, res) => {
    const episodeId = await studio.addEpisode(c, param(req), req.body);
    res.status(201).json({ episodeId, title: await title(c, req, param(req)) });
  }));
  r.put('/episodes/:id', validate({ params: id, body: z.object({ ...episodeFields, number: number.optional() }) }), own((c, req) => studio.updateEpisode(c, param(req), req.body)));
  r.delete('/episodes/:id', validate({ params: id }), own((c, req) => studio.deleteEpisode(c, param(req))));

  // Videos: the same resumable, chunked upload the admins use.
  const file = z.object({ fileName: z.string().trim().min(1).max(255), sizeBytes: z.number().int().min(1), lastModified: z.number().int().min(0).optional(), mimeType: z.string().trim().max(100).optional() });
  r.post('/episodes/:id/uploads', perHour('creator-upload', 200), validate({ params: id, body: file }), own(async (c, req, res) => {
    const out = await studio.startUpload(c, param(req), req.body);
    res.status(out.resumed ? 200 : 201).json(out);
  }));
  r.delete('/episodes/:id/video', validate({ params: id }), own((c, req) => studio.deleteVideo(c, param(req))));
  const mine = (run: (uploadId: string, req: Request, res: Response) => Promise<unknown>) =>
    own(async (c, req, res) => {
      await studio.assertOwnUpload(c, param(req));
      return run(param(req), req, res);
    });
  r.get('/uploads/:id', validate({ params: id }), mine((u) => uploads.getUpload(u)));
  r.put('/uploads/:id/chunks/:index', express.raw({ type: () => true, limit: env.uploads.chunkBytes + 1024 }), validate({ params: z.object({ id: uuid, index: z.coerce.number().int().min(0) }) }), mine((u, req) => {
    if (!Buffer.isBuffer(req.body)) throw new AppError('VALIDATION_FAILED', 'Send the chunk as the raw request body.');
    return uploads.writeChunk(u, Number(req.params.index), req.body, req.get('x-chunk-sha256') ?? undefined);
  }));
  r.post('/uploads/:id/complete', validate({ params: id }), mine((u) => uploads.completeUpload(u)));
  r.post('/uploads/:id/retry', validate({ params: id }), mine((u) => uploads.retryUpload(u)));
  r.delete('/uploads/:id', validate({ params: id }), mine((u) => uploads.cancelUpload(u)));
  r.post('/uploads/:id/subtitles', express.raw({ type: () => true, limit: 5 * 1024 * 1024 + 1024 }), validate({ params: id, query: z.object({ filename: z.string().trim().min(3).max(255), language: z.string().trim().toLowerCase().max(12).optional() }) }), mine((u, req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new AppError('VALIDATION_FAILED', 'Send the subtitle file itself.');
    const q = res.locals.query as { filename: string; language?: string };
    return uploads.addSidecarSubtitle(u, q.filename, req.body, q.language, q.language === 'ar');
  }));
  return r;
}

/** /admin/creators: approve creators and what they publish. */
function adminRoutes(mailer: Mailer) {
  const r = Router();
  r.use(authenticate, requireAdminSession, authorize('admin:access', 'creators:review'));

  r.get('/', validate({ query: z.object({ status: z.enum(CREATOR_STATUSES).optional(), search, ...page }) }), async (req, res) => res.json(await stats.listForAdmin(res.locals.query, apiBaseOf(req))));
  r.get('/stats', async (_req, res) => res.json(await stats.adminStats()));
  r.get('/queue', async (req, res) => res.json({ items: await stats.reviewQueue(apiBaseOf(req)) }));

  r.get('/titles/:id', validate({ params: id }), async (req, res) => res.json(await stats.titleForAdmin(param(req), apiBaseOf(req))));
  const act = (action: TitleAction) => async (req: Request, res: Response) => {
    const out = await reviewTitle(who(req), param(req), action, { reason: req.body?.reason ?? null, episodeIds: req.body?.episodeIds }, mailer);
    await audit(req, { action: `creator.title_${action}`, targetType: 'anime', targetId: param(req), details: { title: out.title, creatorId: out.creatorId, ...(req.body?.reason ? { reason: req.body.reason } : {}) } });
    res.json(await stats.titleForAdmin(param(req), apiBaseOf(req)));
  };
  const episodeIds = z.array(uuid).min(1).max(500).optional();
  r.post('/titles/:id/approve', validate({ params: id, body: z.object({ episodeIds }) }), act('approve'));
  r.post('/titles/:id/reject', validate({ params: id, body: z.object({ reason: reasonText, episodeIds }) }), act('reject'));
  r.post('/titles/:id/remove', validate({ params: id, body: z.object({ reason: reasonText }) }), act('remove'));
  r.post('/titles/:id/restore', validate({ params: id }), act('restore'));
  r.get('/titles/:id/comments', validate({ params: id, query: z.object({ page: page.page }) }), async (req, res) => res.json(await viewers.listComments(param(req), res.locals.query.page, who(req))));
  r.delete('/comments/:id', validate({ params: id }), async (req, res) => {
    await viewers.deleteComment(who(req), param(req), true);
    await audit(req, { action: 'creator.comment_delete', targetType: 'comment', targetId: param(req) });
    res.json({ deleted: true });
  });

  r.get('/:id', validate({ params: id }), async (req, res) => res.json(await stats.detailForAdmin(param(req), apiBaseOf(req))));
  const decide = (action: profile.CreatorAction) => async (req: Request, res: Response) => {
    const why = action === 'approve' ? null : (req.body.reason as string);
    const c = await profile.reviewCreator(who(req), param(req), action, why, mailer);
    await audit(req, { action: `creator.${action}`, targetType: 'creator', targetId: c._id, details: { name: c.name, ...(why ? { reason: why } : {}) } });
    res.json(profile.creatorDto(c, apiBaseOf(req)));
  };
  r.post('/:id/approve', validate({ params: id }), decide('approve'));
  r.post('/:id/reject', validate({ params: id, body: z.object({ reason: reasonText }) }), decide('reject'));
  r.post('/:id/suspend', validate({ params: id, body: z.object({ reason: reasonText }) }), decide('suspend'));
  r.put('/:id/privileges', validate({ params: id, body: z.object({ verified: z.boolean().optional(), trusted: z.boolean().optional(), quotaGb: z.number().min(0.1).max(2000).nullable().optional() }) }), async (req, res) => {
    const { quotaGb, ...rest } = req.body;
    const c = await profile.setPrivileges(param(req), { ...rest, ...(quotaGb !== undefined ? { quotaBytes: quotaGb === null ? null : Math.round(quotaGb * 1024 ** 3) } : {}) });
    await audit(req, { action: 'creator.privileges', targetType: 'creator', targetId: c._id, details: req.body });
    res.json(profile.creatorDto(c, apiBaseOf(req)));
  });
  return r;
}
