// /admin/import: catalogue sync, episode video status, bulk uploads, jobs
// and storage for the dashboard's "Anime Import & Upload" page.
import express, { Router, type Request } from 'express';
import { z } from 'zod';
import { env } from '../../../config/env';
import { cancelJob, enqueueJob, jobStats, listJobs, retryJob, JOB_STATES } from '../../../infrastructure/queue/jobs';
import { AppError, notFound } from '../../../common/errors';
import { auth, authenticate } from '../../Identity_Services/Middleware/authenticate';
import { authorize, requireAdminSession } from '../../Identity_Services/Middleware/authorize';
import { rateLimit } from '../../Identity_Services/Middleware/rateLimit';
import { validate } from '../../Identity_Services/Middleware/validate';
import { audit } from '../../Identity_Services/Services/audit';
import { recordAgreement, setProviderActive } from '../../Content_Access_Services/Services/admin';
import { DISCOVERY_KINDS } from '../../Integrations_Services/Services/anilist';
import { catalogueCounts, missingVideoReport, possibleDuplicateTitles, syncStatus } from '../../Integrations_Services/Services/catalogSync';
import { UPLOAD_STATUSES, MATCH_STATUSES } from '../Models';
import { deleteEpisodeVideo } from '../Services/deleteVideo';
import { checkMediaRoot } from '../Services/storage';
import * as uploads from '../Services/uploads/service';

const uuid = z.uuid();
const idParams = z.object({ id: uuid });
const page = { page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(200).default(50) };
const country = z.string().trim().toUpperCase().regex(/^([A-Z]{2}|WW)$/);

const syncBody = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('discover'),
    kind: z.enum(DISCOVERY_KINDS),
    season: z.enum(['WINTER', 'SPRING', 'SUMMER', 'FALL']).optional(),
    year: z.number().int().min(1900).max(2100).optional(),
    genre: z.string().trim().max(50).optional(),
    format: z.enum(['TV', 'TV_SHORT', 'MOVIE', 'SPECIAL', 'OVA', 'ONA', 'MUSIC']).optional(),
    search: z.string().trim().min(2).max(100).optional(),
    startPage: z.number().int().min(1).max(100).default(1),
    pages: z.number().int().min(1).max(100).default(5),
  }),
  z.object({ type: z.literal('crawl'), fromYear: z.number().int().min(1900).max(2100).optional(), toYear: z.number().int().min(1900).max(2100).optional() }),
  z.object({ type: z.literal('refresh'), limit: z.number().int().min(1).max(20_000).default(1000), olderThanHours: z.number().min(0).max(24 * 365).default(0) }),
  z.object({ type: z.literal('airing'), hours: z.number().int().min(1).max(24 * 14).default(48) }),
  z.object({ type: z.literal('enrich'), limit: z.number().int().min(1).max(100_000).optional(), force: z.boolean().optional() }),
  z.object({ type: z.literal('audit') }),
]);

const createBody = z.object({
  fileName: z.string().trim().min(1).max(255),
  relativePath: z.string().trim().max(1024).optional(),
  sizeBytes: z.number().int().min(1),
  lastModified: z.number().int().min(0).optional(),
  mimeType: z.string().trim().max(100).optional(),
  batchId: uuid.optional(),
  episodeId: uuid.optional(),
  replaceExisting: z.boolean().optional(),
});

const assignBody = z
  .object({
    episodeId: uuid.optional(),
    animeId: uuid.optional(),
    episodeNumber: z.number().int().min(0).max(100_000).optional(),
    seasonNumber: z.number().int().min(0).max(1000).optional(),
    createEpisode: z.boolean().optional(),
    replaceExisting: z.boolean().optional(),
  })
  .refine((b) => b.episodeId || (b.animeId && b.episodeNumber !== undefined), { message: 'Choose an episode, or a title and an episode number' });

export function adminImportRouter() {
  const r = Router();
  r.use(authenticate, requireAdminSession, authorize('admin:access'), authorize('catalog:manage'));
  const who = (req: Request) => auth(req).userId;

  // Dashboard numbers.
  r.get('/overview', async (_req, res) => {
    const [catalogue, uploadStats, jobs, rights, storage] = await Promise.all([catalogueCounts(), uploads.uploadStats(), jobStats(), uploads.uploadRightsStatus(), checkMediaRoot()]);
    res.json({ catalogue, uploads: uploadStats, jobs, rights, storage, limits: { maxFileBytes: env.uploads.maxFileBytes, chunkBytes: env.uploads.chunkBytes, protocols: env.uploads.protocols } });
  });
  r.get('/storage', async (_req, res) => res.json(await uploads.storageUsage()));

  // Catalogue sync.
  r.get('/sync', async (_req, res) => res.json(await syncStatus()));
  r.post('/sync', rateLimit({ name: 'catalog-sync-run', windowMs: 60_000, max: 20 }), validate({ body: syncBody }), async (req, res) => {
    const { type, ...payload } = req.body as z.infer<typeof syncBody>;
    const { job, created } = await enqueueJob(`catalog.${type}`, payload, { createdBy: who(req), dedupeKey: type === 'crawl' || type === 'enrich' ? `catalog.${type}` : undefined, maxAttempts: type === 'crawl' ? 20 : 3, priority: 1 });
    await audit(req, { action: 'catalog.sync_started', targetType: 'background_job', targetId: job._id, details: { type, ...payload } });
    res.status(created ? 202 : 200).json({ job, created });
  });
  r.get('/missing', validate({ query: z.object({ search: z.string().trim().max(100).optional(), onlyPartial: z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1').optional(), ...page }) }), async (_req, res) =>
    res.json(await missingVideoReport(res.locals.query)),
  );
  r.get('/duplicates', async (_req, res) => res.json({ items: await possibleDuplicateTitles(200) }));
  r.get('/titles', validate({ query: z.object({ q: z.string().trim().min(1).max(100) }) }), async (_req, res) => res.json({ items: await uploads.searchTitles(res.locals.query.q) }));
  r.get('/anime/:id/episodes', validate({ params: idParams }), async (req, res) => res.json(await uploads.episodeVideoStates(req.params.id as string)));

  // Streaming rights for uploaded videos (one-time confirmation, recorded like any provider agreement).
  r.post(
    '/rights',
    authorize('licenses:manage'),
    validate({ body: z.object({ reference: z.string().trim().min(3).max(255), territories: z.array(country).min(1).max(250).default(['WW']), expiresAt: z.coerce.date(), notes: z.string().trim().max(2000).optional() }) }),
    async (req, res) => {
      const p = await uploads.uploadsProvider();
      const now = new Date();
      if (req.body.expiresAt <= now) throw new AppError('VALIDATION_FAILED', 'The end date must be in the future.', { field: 'expiresAt' });
      await recordAgreement(p._id, { reference: req.body.reference, territories: req.body.territories, distribution_types: ['STREAMING'], commercial_use: true, starts_at: now, expires_at: req.body.expiresAt, notes: req.body.notes ?? 'Streaming rights for videos uploaded by Mangawy admins' }, who(req));
      const out = await setProviderActive(p._id, true);
      await audit(req, { action: 'uploads.rights_confirmed', targetType: 'content_provider', targetId: p._id, details: { reference: req.body.reference, territories: req.body.territories, expiresAt: req.body.expiresAt } });
      res.json({ rights: await uploads.uploadRightsStatus(), health: out.health });
    },
  );

  // Jobs.
  r.get('/jobs', validate({ query: z.object({ status: z.enum(JOB_STATES).optional(), type: z.string().max(100).optional(), ...page }) }), async (_req, res) => res.json(await listJobs(res.locals.query)));
  r.post('/jobs/:id/retry', validate({ params: idParams }), async (req, res) => {
    const job = await retryJob(req.params.id as string);
    if (!job) throw new AppError('CONFLICT', 'Only failed or cancelled jobs can be retried.');
    await audit(req, { action: 'jobs.retry', targetType: 'background_job', targetId: job._id, details: { type: job.type } });
    res.json(job);
  });
  r.post('/jobs/:id/cancel', validate({ params: idParams }), async (req, res) => {
    const job = await cancelJob(req.params.id as string);
    if (!job) throw notFound('Queued or running job');
    await audit(req, { action: 'jobs.cancel', targetType: 'background_job', targetId: job._id, details: { type: job.type } });
    res.json(job);
  });

  // Uploads.
  r.get('/uploads', validate({ query: z.object({ status: z.enum(UPLOAD_STATUSES).optional(), matchStatus: z.enum(MATCH_STATUSES).optional(), batchId: uuid.optional(), search: z.string().trim().max(200).optional(), ...page }) }), async (_req, res) =>
    res.json(await uploads.listUploads(res.locals.query)),
  );
  r.post('/uploads', rateLimit({ name: 'upload-create', windowMs: 60_000, max: 2000 }), validate({ body: createBody }), async (req, res) => {
    const out = await uploads.createUpload(req.body, who(req));
    if (!out.resumed) await audit(req, { action: 'uploads.started', targetType: 'video_upload', targetId: out.upload.id, details: { file: out.upload.relativePath, sizeBytes: out.upload.sizeBytes, match: out.upload.match.status } });
    res.status(out.resumed ? 200 : 201).json(out);
  });
  r.post('/uploads/rematch', validate({ body: z.object({ ids: z.array(uuid).max(2000).optional() }) }), async (req, res) => res.json(await uploads.rematchUploads(req.body.ids)));
  r.get('/uploads/:id', validate({ params: idParams }), async (req, res) => res.json(await uploads.getUpload(req.params.id as string)));
  r.put(
    '/uploads/:id/chunks/:index',
    express.raw({ type: () => true, limit: env.uploads.chunkBytes + 1024 }),
    validate({ params: z.object({ id: uuid, index: z.coerce.number().int().min(0) }) }),
    async (req, res) => {
      if (!Buffer.isBuffer(req.body)) throw new AppError('VALIDATION_FAILED', 'Send the chunk as the raw request body.');
      res.json(await uploads.writeChunk(req.params.id as string, Number(req.params.index), req.body, req.get('x-chunk-sha256') ?? undefined));
    },
  );
  r.post('/uploads/:id/complete', validate({ params: idParams }), async (req, res) => res.json(await uploads.completeUpload(req.params.id as string)));
  r.post(
    '/uploads/:id/subtitles',
    express.raw({ type: () => true, limit: 5 * 1024 * 1024 + 1024 }),
    validate({ params: idParams, query: z.object({ filename: z.string().trim().min(3).max(255), language: z.string().trim().toLowerCase().max(12).optional(), default: z.coerce.boolean().optional() }) }),
    async (req, res) => {
      if (!Buffer.isBuffer(req.body) || !req.body.length) throw new AppError('VALIDATION_FAILED', 'Send the subtitle file as the raw request body.');
      const q = res.locals.query as { filename: string; language?: string; default?: boolean };
      res.json(await uploads.addSidecarSubtitle(req.params.id as string, q.filename, req.body, q.language, q.default));
    },
  );
  r.post('/uploads/:id/assign', validate({ params: idParams, body: assignBody }), async (req, res) => {
    const out = await uploads.assignUpload(req.params.id as string, req.body, who(req));
    await audit(req, { action: 'uploads.assigned', targetType: 'video_upload', targetId: out.id, details: { episodeId: out.match.episodeId, replaceExisting: out.replaceExisting } });
    res.json(out);
  });
  // The uploaded video of an episode, its files in storage included.
  r.delete('/episodes/:id/video', authorize('streaming:manage'), validate({ params: idParams }), async (req, res) => {
    const out = await deleteEpisodeVideo(req.params.id as string);
    await audit(req, { action: 'uploads.video_deleted', targetType: 'anime_episode', targetId: out.episodeId, details: { ...out } });
    res.json(out);
  });
  // Import from MEGA: the server downloads the file and processes it like an upload.
  r.post(
    '/episodes/:id/mega',
    authorize('streaming:manage'),
    rateLimit({ name: 'mega-import', windowMs: 60_000, max: 30 }),
    validate({ params: idParams, body: z.object({ url: z.string().trim().min(8).max(2000), replaceExisting: z.boolean().optional() }) }),
    async (req, res) => {
      const { startMegaImport } = await import('../Services/megaImport');
      const out = await startMegaImport(req.params.id as string, req.body.url, who(req), { replaceExisting: req.body.replaceExisting });
      // The link's key opens the file: it is not written to the audit log.
      await audit(req, { action: 'uploads.mega_import', targetType: 'anime_episode', targetId: req.params.id as string, details: { uploadId: out.upload.id, megaFile: out.fileId, file: out.upload.fileName, sizeBytes: out.upload.sizeBytes, resumed: out.resumed } });
      res.status(202).json({ upload: out.upload, resumed: out.resumed });
    },
  );
  // Upload MP4: the server downloads the file behind a direct link and processes it like an upload.
  r.post(
    '/episodes/:id/mp4',
    authorize('streaming:manage'),
    rateLimit({ name: 'mp4-import', windowMs: 60_000, max: 30 }),
    validate({ params: idParams, body: z.object({ url: z.string().trim().min(8).max(4000), replaceExisting: z.boolean().optional() }) }),
    async (req, res) => {
      const { startMp4Import } = await import('../Services/mp4Import');
      const out = await startMp4Import(req.params.id as string, req.body.url, who(req), { replaceExisting: req.body.replaceExisting });
      // Only the site: a link may carry a secret that opens the file.
      await audit(req, { action: 'uploads.mp4_import', targetType: 'anime_episode', targetId: req.params.id as string, details: { uploadId: out.upload.id, site: out.host, file: out.upload.fileName, sizeBytes: out.upload.sizeBytes, resumed: out.resumed, replaced: out.replaced } });
      res.status(202).json({ upload: out.upload, resumed: out.resumed });
    },
  );
  r.post('/uploads/:id/retry', validate({ params: idParams }), async (req, res) => {
    const out = await uploads.retryUpload(req.params.id as string);
    await audit(req, { action: 'uploads.retry', targetType: 'video_upload', targetId: out.id });
    res.json(out);
  });
  r.delete('/uploads/:id', validate({ params: idParams }), async (req, res) => {
    const out = await uploads.cancelUpload(req.params.id as string);
    await audit(req, { action: 'uploads.cancelled', targetType: 'video_upload', targetId: out.id });
    res.json(out);
  });
  return r;
}
