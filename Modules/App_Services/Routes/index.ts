import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express, { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { AppError, notFound } from '../../../common/errors';
import { apiBaseOf } from '../../../common/http';
import { auth, authenticate } from '../../Identity_Services/Middleware/authenticate';
import { authorize, requireAdminSession } from '../../Identity_Services/Middleware/authorize';
import { rateLimit } from '../../Identity_Services/Middleware/rateLimit';
import { validate } from '../../Identity_Services/Middleware/validate';
import { audit } from '../../Identity_Services/Services/audit';
import type { IAppRelease } from '../Models';
import * as releases from '../Services/releases';

const id = z.object({ id: z.uuid() });
const param = (req: Request, name = 'id') => req.params[name] as string;

/** App updates for phones. Mounted under /api/v1. */
export function appRouter() {
  const r = Router();
  const open = rateLimit({ name: 'app-update', windowMs: 60_000, max: 600 });

  // What the app asks when it opens: is there something newer than me, and must I have it?
  r.get(
    '/app/update',
    open,
    validate({ query: z.object({ build: z.coerce.number().int().min(0), sdk: z.coerce.number().int().min(1).max(1000).default(1000) }) }),
    async (req, res) => {
      const { build, sdk } = res.locals.query;
      const found = await releases.updateFor(build, sdk);
      res.set('Cache-Control', 'no-store');
      if (!found) return void res.json({ update: null });
      const u = found.release;
      res.json({ update: { id: u._id, version: u.version_name, build: u.build, forced: found.forced, sizeBytes: u.size_bytes, notes: u.notes, notesAr: u.notes_ar, publishedAt: u.published_at, url: releases.downloadUrl(u, apiBaseOf(req)) } });
    },
  );
  // One link that always gives the newest APK, to share with people who do not have the app yet.
  r.get('/app/download', open, async (req, res) => {
    const u = await releases.latestRelease();
    if (!u) throw notFound('App');
    res.set('Cache-Control', 'no-store');
    res.redirect(302, releases.downloadUrl(u, apiBaseOf(req)));
  });
  r.get('/media/public/app/:id/:file', open, validate({ params: id.extend({ file: z.string().max(200) }) }), async (req, res) => {
    const u = await releases.downloadable(param(req));
    if (!u) throw notFound('Update');
    await sendApk(req, res, u);
  });

  r.use('/admin/app-releases', adminRoutes());
  return r;
}

/** The APK, or the rest of it: a phone whose connection dropped asks for the bytes it does not have yet. */
async function sendApk(req: Request, res: Response, u: IAppRelease) {
  const size = u.size_bytes;
  res.set({
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Content-Type': 'application/vnd.android.package-archive',
    'Content-Disposition': `attachment; filename="${param(req, 'file').replace(/[^\w.-]+/g, '_')}"`,
    'X-Content-Type-Options': 'nosniff',
  });
  let start = 0;
  let end = size;
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.get('range') ?? '');
  if (range) {
    start = Number(range[1]);
    end = range[2] ? Math.min(size, Number(range[2]) + 1) : size;
    if (start >= end) {
      res.set({ 'Content-Range': `bytes */${size}`, 'Cache-Control': 'no-store' });
      return void res.status(416).end();
    }
    res.status(206).set('Content-Range', `bytes ${start}-${end - 1}/${size}`);
  }
  res.set('Content-Length', String(end - start));
  if (req.method === 'HEAD') return void res.end();
  if (start === 0) void releases.countDownload(u._id).catch(() => undefined);
  try {
    await pipeline(Readable.from(releases.readBytes(u, start, end), { objectMode: false }), res);
  } catch (e) {
    if ((e as { code?: string }).code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('[app] download failed', e);
    // Part of the file is out already: cutting the connection tells the phone to ask for the rest.
    res.destroy();
  }
}

const notes = z.string().trim().max(2000).nullable().optional();

function adminRoutes() {
  const r = Router();
  r.use(authenticate, requireAdminSession, authorize('admin:access'), authorize('app:release'));

  r.get('/', async (req, res) => {
    const base = apiBaseOf(req);
    res.json({ items: (await releases.listReleases()).map((x) => releases.releaseDto(x, base)), downloadUrl: `${base}/api/v1/app/download` });
  });
  r.post(
    '/',
    validate({
      body: z.object({
        fileName: z.string().trim().min(1).max(255).regex(/\.apk$/i, 'Choose an .apk file.'),
        sizeBytes: z.number().int().min(1).max(releases.MAX_APK_BYTES, 'The APK is too big (500 MB at most).'),
        fileKey: z.string().trim().min(1).max(400),
      }),
    }),
    async (req, res) => {
      const u = await releases.startUpload(req.body, auth(req).userId);
      res.status(201).json({ id: u._id, partBytes: u.part_bytes, have: u.received_parts });
    },
  );
  r.put('/:id/parts/:index', validate({ params: id.extend({ index: z.coerce.number().int().min(0).max(100_000) }) }), express.raw({ type: () => true, limit: releases.PART_BYTES }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new AppError('VALIDATION_FAILED', 'Send the part of the file itself.');
    await releases.savePart(param(req), Number(param(req, 'index')), req.body, req.get('x-chunk-sha256'));
    res.status(204).end();
  });
  r.post('/:id/finish', validate({ params: id }), async (req, res) => {
    const u = await releases.finishUpload(param(req));
    await audit(req, { action: 'app.upload', targetType: 'app_release', targetId: u._id, details: { version: u.version_name, build: u.build, sizeBytes: u.size_bytes } });
    res.json(releases.releaseDto(u, apiBaseOf(req)));
  });
  r.patch('/:id', validate({ params: id, body: z.object({ forced: z.boolean().optional(), notes, notesAr: notes, publish: z.literal(true).optional() }) }), async (req, res) => {
    const { release: u, publishing } = await releases.updateRelease(param(req), req.body);
    await audit(req, { action: publishing ? 'app.publish' : 'app.update', targetType: 'app_release', targetId: u._id, details: { version: u.version_name, build: u.build, forced: u.forced } });
    res.json(releases.releaseDto(u, apiBaseOf(req)));
  });
  r.delete('/:id', validate({ params: id }), async (req, res) => {
    const u = await releases.removeRelease(param(req));
    await audit(req, { action: 'app.delete', targetType: 'app_release', targetId: u._id, details: { version: u.version_name, build: u.build, status: u.status } });
    res.json({ deleted: true });
  });
  return r;
}
