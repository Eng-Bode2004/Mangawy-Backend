// Admin video uploads: resumable chunked upload → inspection (checksum,
// duplicate check, ffprobe validation, episode matching) → processing
// (thumbnail, HLS/MP4 packages, subtitles) → the episode becomes streamable.
//
// - Chunks are written straight into place in a temp file under
//   MEDIA_ROOT/_uploads, in any order, several at a time. When the server's
//   disk is too small for the file, the chunks go to the storage bucket instead
//   and ffmpeg reads them from there (see staging.ts). The server keeps
//   the list of received chunks, so an interrupted upload (closed tab, lost
//   connection, server restart) resumes with only the missing chunks.
// - Nothing is marked available until packaging succeeded: the streaming
//   asset is created by the ingest step only after ffmpeg finished and the
//   manifest was verified.
// - Packages go to the configured storage (LOCAL MEDIA_ROOT), private:
//   playback goes through signed, session-bound URLs as before.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../../../../config/env';
import { AppError, notFound } from '../../../../common/errors';
import { enqueueJob, NonRetryableJobError, registerJobHandler, scheduleRecurring, type JobContext } from '../../../../infrastructure/queue/jobs';
import { logger, metrics } from '../../../../infrastructure/observability';
import { Anime, AnimeEpisode, AnimeSeason } from '../../../Anime_Services/Models';
import { ContentAccessRule, ContentLicense, ContentProvider, StreamingAsset, Subtitle } from '../../../Content_Access_Services/Models';
import { MediaAsset, StorageProvider, VideoUpload, type IVideoUpload, type UploadMatch, type UploadStatus } from '../../Models';
import { ingestEpisodeVideo, ingestSubtitle } from '../ingest';
import { convertSubtitleToVtt, extractThumbnail, probeDetailed, type Rung } from '../packager';
import { assertRoomFor, localPath, mediaRoot, moveToStorage, objectStorageConfigured, storageError, storageForNewMedia } from '../storage';
import { matchUploadPath, parseSubtitleName, SUBTITLE_EXTENSIONS, VIDEO_EXTENSIONS } from './matcher';
import { chooseStaging, deleteStaged, openStaged, putChunk, stagedExists, stagedHead, stagedIds, stagedSha256 } from './staging';

const log = logger('uploads');
export const UPLOADS_PROVIDER = 'Mangawy Uploads';
const TEMP_DIR = '_uploads';
/** Quality ladder for uploaded episodes (only rungs at or below the source height are made). */
export const UPLOAD_LADDER: Rung[] = [
  { height: 360, videoKbps: 800 },
  { height: 720, videoKbps: 2500 },
  { height: 1080, videoKbps: 5000 },
];
const ACTIVE: UploadStatus[] = ['UPLOADING', 'UPLOADED', 'INSPECTING', 'NEEDS_REVIEW', 'QUEUED', 'PROCESSING'];

const tempKey = (id: string, suffix = 'part') => `${TEMP_DIR}/${id}.${suffix}`;
export const tempFile = (id: string, suffix = 'part') => localPath(tempKey(id, suffix));
const extOf = (name: string) => (name.includes('.') ? name.split('.').pop()!.toLowerCase() : '');

/** The content provider that owns uploaded videos (created on first use, inactive until the rights are confirmed). */
export async function uploadsProvider() {
  return ContentProvider.findOneAndUpdate(
    { name: UPLOADS_PROVIDER },
    { $setOnInsert: { name: UPLOADS_PROVIDER, provider_type: 'INTERNAL', adapter: 'MANGAWY_STORAGE', is_active: false, configuration: { protocols: env.uploads.protocols }, priority: 60 } },
    { upsert: true, returnDocument: 'after' },
  ).orFail();
}

// ── DTO ────────────────────────────────────────────────────────────────

export async function uploadDto(u: IVideoUpload) {
  return {
    id: u._id,
    batchId: u.batch_id,
    status: u.status,
    source: u.remote_source?.kind ?? 'BROWSER',
    staging: u.staging ?? 'DISK',
    fileName: u.original_filename,
    relativePath: u.relative_path,
    sizeBytes: u.size_bytes,
    chunkSize: u.chunk_size,
    totalChunks: u.total_chunks,
    receivedChunks: u.received_chunks,
    bytesReceived: u.bytes_received,
    resumeAt: u.status === 'UPLOADING' ? (u.resume_at ?? null) : null,
    sha256: u.sha256,
    duplicateOf: u.duplicate_of,
    match: {
      status: u.match.status,
      confidence: u.match.confidence,
      animeId: u.match.anime_id,
      episodeId: u.match.episode_id,
      seasonNumber: u.match.season_number,
      episodeNumber: u.match.episode_number,
      parsed: u.match.parsed,
      candidates: u.match.candidates.map((c) => ({ animeId: c.anime_id, title: c.title, format: c.format, seasonYear: c.season_year, score: c.score })),
      reasons: u.match.reasons,
      matchedBy: u.match.matched_by,
    },
    probe: u.probe,
    sidecarSubtitles: u.sidecar_subtitles.map((s) => ({ language: s.language, filename: s.filename, isDefault: s.is_default })),
    replaceExisting: u.replace_existing,
    stage: u.stage,
    stagesDone: u.stages_done,
    error: u.error,
    attempts: u.attempts,
    jobId: u.job_id,
    subtitleLanguages: u.subtitle_languages,
    streamingAssetIds: u.streaming_asset_ids,
    createdAt: u.created_at,
    updatedAt: u.updated_at,
    /** When the whole file had arrived, conversion began, and the episode became playable. */
    uploadedAt: u.uploaded_at ?? null,
    processingStartedAt: u.processing_started_at ?? null,
    completedAt: u.completed_at,
  };
}

async function withTitles(items: IVideoUpload[]) {
  const animeIds = [...new Set(items.map((u) => u.match.anime_id).filter((x): x is string => !!x))];
  const episodeIds = [...new Set(items.map((u) => u.match.episode_id).filter((x): x is string => !!x))];
  const [anime, episodes] = await Promise.all([Anime.find({ _id: { $in: animeIds } }, { title: 1 }).lean(), AnimeEpisode.find({ _id: { $in: episodeIds } }, { episode_number: 1, title: 1 }).lean()]);
  const a = new Map(anime.map((x) => [x._id, x.title]));
  const e = new Map(episodes.map((x) => [x._id, x]));
  return Promise.all(
    items.map(async (u) => ({
      ...(await uploadDto(u)),
      animeTitle: u.match.anime_id ? (a.get(u.match.anime_id) ?? null) : null,
      episodeTitle: u.match.episode_id ? (e.get(u.match.episode_id)?.title ?? null) : null,
    })),
  );
}

// ── Creating and receiving ─────────────────────────────────────────────

export interface CreateUploadInput {
  fileName: string;
  relativePath?: string;
  sizeBytes: number;
  lastModified?: number;
  mimeType?: string;
  batchId?: string;
  /** Upload straight to this episode (from the admin Anime page): no file-name matching. */
  episodeId?: string;
  /** With episodeId: replace a video the episode already has. */
  replaceExisting?: boolean;
  /** The server fetches the file itself (Import from MEGA, Upload MP4) instead of receiving chunks. */
  remoteSource?: NonNullable<IVideoUpload['remote_source']>;
}

/** Reserves the file at full size so chunks can land anywhere. */
export async function reserveTempFile(id: string, sizeBytes: number) {
  try {
    await mkdir(path.join(mediaRoot(), TEMP_DIR), { recursive: true });
    // The file is sparse, so a full disk would only show up half-way through the upload.
    await assertRoomFor(sizeBytes);
    const fh = await open(tempFile(id), 'w');
    try {
      await fh.truncate(sizeBytes);
    } finally {
      await fh.close();
    }
  } catch (e) {
    throw storageError(e);
  }
}

/** Starts an upload, or returns the unfinished one for the same file so the browser can resume it. */
export async function createUpload(input: CreateUploadInput, userId: string) {
  const ext = extOf(input.fileName);
  if (!VIDEO_EXTENSIONS.includes(ext)) throw new AppError('VALIDATION_FAILED', `.${ext || '?'} is not a video file Mangawy accepts (${VIDEO_EXTENSIONS.join(', ')}).`, { field: 'fileName' });
  if (input.sizeBytes > env.uploads.maxFileBytes) throw new AppError('VALIDATION_FAILED', `The file is larger than the ${Math.round(env.uploads.maxFileBytes / 1024 ** 3)} GB limit.`, { field: 'sizeBytes' });
  const relativePath = (input.relativePath || input.fileName).replace(/\\/g, '/').slice(0, 1024);
  const target = input.episodeId ? await AnimeEpisode.findById(input.episodeId).lean() : null;
  if (input.episodeId && !target) throw notFound('Episode');
  const fingerprint = createHash('sha256').update(`${relativePath}\0${input.sizeBytes}\0${input.lastModified ?? ''}\0${input.episodeId ?? ''}`).digest('hex');
  const existing = await VideoUpload.findOne({ uploaded_by: userId, fingerprint, status: { $in: ['UPLOADING', 'FAILED'] }, stages_done: { $size: 0 } }).sort({ created_at: -1 });
  if (existing && existing.status === 'UPLOADING') {
    // The partial file can be gone (a redeploy empties the server's disk): receive it again from the start.
    if (existing.staging !== 'STORAGE' && !(await stat(tempFile(existing._id)).catch(() => null))) {
      await reserveTempFile(existing._id, input.sizeBytes);
      existing.received_chunks = [];
      existing.bytes_received = 0;
    }
    if (input.replaceExisting !== undefined) existing.replace_existing = input.replaceExisting;
    existing.last_activity_at = new Date();
    await existing.save();
    return { upload: (await withTitles([existing.toObject()]))[0]!, resumed: true };
  }
  const chunk = env.uploads.chunkBytes;
  let match = await matchUploadPath(relativePath);
  if (target) {
    const season = await AnimeSeason.findById(target.anime_season_id, { season_number: 1 }).lean();
    match = {
      ...match,
      status: 'MANUAL',
      confidence: 1,
      anime_id: target.anime_id,
      episode_id: target._id,
      season_number: season?.season_number ?? 1,
      episode_number: target.episode_number,
      reasons: [],
      matched_at: new Date(),
      matched_by: userId,
    } as UploadMatch;
  }
  // The file first: when the server cannot store it, no upload is left behind looking busy.
  const uploadId = crypto.randomUUID();
  const staging = await chooseStaging(input.sizeBytes);
  if (staging === 'DISK') await reserveTempFile(uploadId, input.sizeBytes);
  const upload = await VideoUpload.create({
    _id: uploadId,
    batch_id: input.batchId ?? crypto.randomUUID(),
    original_filename: input.fileName.slice(0, 255),
    relative_path: relativePath,
    size_bytes: input.sizeBytes,
    mime_type: input.mimeType?.slice(0, 100) ?? null,
    fingerprint,
    chunk_size: chunk,
    total_chunks: Math.ceil(input.sizeBytes / chunk),
    match,
    replace_existing: !!input.replaceExisting,
    remote_source: input.remoteSource ?? null,
    staging,
    uploaded_by: userId,
  }).catch(async (e) => {
    await rm(tempFile(uploadId), { force: true });
    throw e;
  });
  metrics.inc('uploads_started_total');
  return { upload: (await withTitles([upload.toObject()]))[0]!, resumed: false };
}

/** Writes one chunk in place. Idempotent: re-sending a chunk is harmless. */
export async function writeChunk(id: string, index: number, body: Buffer, sha256?: string) {
  const u = await VideoUpload.findById(id, { status: 1, chunk_size: 1, total_chunks: 1, size_bytes: 1, staging: 1 }).lean();
  if (!u) throw notFound('Upload');
  if (u.status !== 'UPLOADING') throw new AppError('CONFLICT', `This upload is ${u.status.toLowerCase()}, not receiving chunks.`);
  if (!Number.isInteger(index) || index < 0 || index >= u.total_chunks) throw new AppError('VALIDATION_FAILED', 'Chunk index out of range.', { field: 'index' });
  const expected = index === u.total_chunks - 1 ? u.size_bytes - index * u.chunk_size : u.chunk_size;
  if (body.length !== expected) throw new AppError('VALIDATION_FAILED', `Chunk ${index} must be ${expected} bytes (got ${body.length}).`, { field: 'body' });
  if (sha256 && createHash('sha256').update(body).digest('hex') !== sha256.toLowerCase()) throw new AppError('VALIDATION_FAILED', `Chunk ${index} was damaged in transit (checksum mismatch); send it again.`);
  try {
    if (u.staging === 'STORAGE') await putChunk(id, index, body).catch((e: Error) => {
      throw new AppError('STORAGE_UNAVAILABLE', `Storage did not accept part ${index} of the video (${e.message.slice(0, 200)}). The upload resumes when you try again.`);
    });
    else {
      const fh = await open(tempFile(id), 'r+');
      try {
        await fh.write(body, 0, body.length, index * u.chunk_size);
      } finally {
        await fh.close();
      }
    }
  } catch (e) {
    // Gone since the upload started (the server was redeployed): starting it again resumes it.
    if ((e as { code?: string }).code === 'ENOENT') throw new AppError('CONFLICT', 'The server restarted and lost the part already sent. Press Retry to send it again.');
    throw storageError(e);
  }
  const updated = await VideoUpload.findOneAndUpdate(
    { _id: id, status: 'UPLOADING', received_chunks: { $ne: index } },
    { $addToSet: { received_chunks: index }, $inc: { bytes_received: body.length }, $set: { last_activity_at: new Date() } },
    { returnDocument: 'after', projection: { received_chunks: 1, bytes_received: 1, total_chunks: 1 } },
  ).lean();
  metrics.inc('upload_chunks_total');
  const cur = updated ?? (await VideoUpload.findById(id, { received_chunks: 1, bytes_received: 1, total_chunks: 1 }).lean())!;
  return { received: cur.received_chunks.length, totalChunks: cur.total_chunks, bytesReceived: cur.bytes_received };
}

/** All chunks are in: queue the inspection (checksum, validation, matching). */
export async function completeUpload(id: string) {
  const u = await VideoUpload.findById(id);
  if (!u) throw notFound('Upload');
  if (u.status !== 'UPLOADING') return (await withTitles([u.toObject()]))[0]!;
  const missing: number[] = [];
  const have = new Set(u.received_chunks);
  for (let i = 0; i < u.total_chunks && missing.length < 50; i++) if (!have.has(i)) missing.push(i);
  if (missing.length) throw new AppError('CONFLICT', `${u.total_chunks - have.size} chunk(s) are still missing.`, { details: { missing } });
  if (u.staging !== 'STORAGE') {
    const size = (await stat(tempFile(id))).size;
    if (size !== u.size_bytes) throw new AppError('CONFLICT', `The stored file is ${size} bytes, expected ${u.size_bytes}.`);
  }
  u.status = 'UPLOADED';
  u.last_activity_at = new Date();
  u.uploaded_at = u.last_activity_at;
  await u.save();
  const { job } = await enqueueJob('upload.inspect', { uploadId: id }, { dedupeKey: `upload.inspect:${id}`, priority: 5 });
  await VideoUpload.updateOne({ _id: id }, { job_id: job._id });
  metrics.inc('uploads_completed_total');
  return (await withTitles([(await VideoUpload.findById(id).lean())!]))[0]!;
}

/** A subtitle file dropped with the video ("01.ar.srt"). Converted to WebVTT during processing. */
export async function addSidecarSubtitle(id: string, filename: string, content: Buffer, language?: string, isDefault = false) {
  const u = await VideoUpload.findById(id);
  if (!u) throw notFound('Upload');
  if (['CANCELLED', 'EXPIRED', 'DUPLICATE'].includes(u.status)) throw new AppError('CONFLICT', `This upload is ${u.status.toLowerCase()}.`);
  const ext = extOf(filename);
  if (!SUBTITLE_EXTENSIONS.includes(ext)) throw new AppError('VALIDATION_FAILED', `Subtitles must be ${SUBTITLE_EXTENSIONS.join(', ')}.`, { field: 'filename' });
  if (content.length > 5 * 1024 * 1024) throw new AppError('VALIDATION_FAILED', 'Subtitle files are limited to 5 MB.');
  const lang = (language || parseSubtitleName(filename).language).toLowerCase();
  if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(lang) || lang === 'und') throw new AppError('VALIDATION_FAILED', 'Could not tell the subtitle language from the file name; choose it.', { field: 'language' });
  const tempName = `${id}.sub.${lang}.${ext}`;
  await writeFile(localPath(`${TEMP_DIR}/${tempName}`), content);
  const entry = { language: lang, filename: filename.slice(0, 255), temp_name: tempName, is_default: isDefault };
  u.sidecar_subtitles = [...u.sidecar_subtitles.filter((s) => s.language !== lang), entry];
  if (isDefault) u.sidecar_subtitles = u.sidecar_subtitles.map((s) => ({ ...s, is_default: s.language === lang }));
  // Processing already went past subtitles (or the episode is live): add the track now.
  if (u.stages_done.includes('subtitles') && u.match.episode_id) {
    try {
      await ingestSidecar(entry, u.match.episode_id, u.uploaded_by);
    } finally {
      await rm(localPath(`${TEMP_DIR}/${tempName}`), { force: true });
    }
    u.subtitle_languages = [...new Set([...u.subtitle_languages, lang])];
    (await import('../../../Content_Access_Services/Services/engine')).clearStreamingCaches();
  }
  await u.save();
  return (await withTitles([u.toObject()]))[0]!;
}

// ── Manual assignment, retry, cancel ───────────────────────────────────

export interface AssignInput {
  episodeId?: string;
  animeId?: string;
  episodeNumber?: number;
  seasonNumber?: number;
  /** Create the episode record when the catalogue does not have that number yet. */
  createEpisode?: boolean;
  replaceExisting?: boolean;
}

export async function assignUpload(id: string, input: AssignInput, adminId: string) {
  const u = await VideoUpload.findById(id);
  if (!u) throw notFound('Upload');
  if (['PROCESSING', 'READY', 'CANCELLED', 'EXPIRED'].includes(u.status)) throw new AppError('CONFLICT', `This upload is ${u.status.toLowerCase()}; it cannot be reassigned.`);
  let episode = input.episodeId ? await AnimeEpisode.findById(input.episodeId).lean() : null;
  if (input.episodeId && !episode) throw notFound('Episode');
  if (!episode) {
    if (!input.animeId || !input.episodeNumber) throw new AppError('VALIDATION_FAILED', 'Choose an episode, or a title and an episode number.');
    const anime = await Anime.findById(input.animeId).lean();
    if (!anime) throw notFound('Anime');
    const seasonNumber = input.seasonNumber ?? 1;
    let season = await AnimeSeason.findOne({ anime_id: anime._id, season_number: seasonNumber }).lean();
    episode = season ? await AnimeEpisode.findOne({ anime_season_id: season._id, episode_number: input.episodeNumber }).lean() : null;
    if (!episode) {
      if (!input.createEpisode) throw new AppError('NOT_FOUND', `"${anime.title}" has no episode ${input.episodeNumber}${seasonNumber !== 1 ? ` in season ${seasonNumber}` : ''}. Tick "create episode" to add it.`);
      season ??= (await AnimeSeason.findOneAndUpdate({ anime_id: anime._id, season_number: seasonNumber }, { $setOnInsert: { anime_id: anime._id, season_number: seasonNumber } }, { upsert: true, returnDocument: 'after' }).orFail()).toObject();
      episode = (
        await AnimeEpisode.findOneAndUpdate(
          { anime_season_id: season._id, episode_number: input.episodeNumber },
          { $setOnInsert: { anime_season_id: season._id, anime_id: anime._id, episode_number: input.episodeNumber, is_published: anime.is_published } },
          { upsert: true, returnDocument: 'after' },
        ).orFail()
      ).toObject();
    }
  }
  const season = await AnimeSeason.findById(episode.anime_season_id, { season_number: 1 }).lean();
  u.match = {
    ...u.match,
    status: 'MANUAL',
    confidence: 1,
    anime_id: episode.anime_id,
    episode_id: episode._id,
    season_number: season?.season_number ?? 1,
    episode_number: episode.episode_number,
    reasons: [],
    matched_at: new Date(),
    matched_by: adminId,
  } as UploadMatch;
  if (input.replaceExisting !== undefined) u.replace_existing = input.replaceExisting;
  await u.save();
  // Already inspected and only waiting for a decision: go straight on.
  if (u.status === 'NEEDS_REVIEW' || u.status === 'FAILED' || u.status === 'DUPLICATE') {
    const decision = await reviewDecision(u.toObject(), true);
    if (decision.ok) await queueProcessing(u._id);
    else await VideoUpload.updateOne({ _id: u._id }, { status: 'NEEDS_REVIEW', 'match.reasons': decision.reasons });
  }
  return (await withTitles([(await VideoUpload.findById(id).lean())!]))[0]!;
}

async function queueProcessing(id: string) {
  const { job } = await enqueueJob('upload.process', { uploadId: id }, { dedupeKey: `upload.process:${id}`, priority: 3, maxAttempts: 3 });
  await VideoUpload.updateOne({ _id: id }, { status: 'QUEUED', job_id: job._id, error: null });
}

/** Retries a failed upload from the stage it failed in. */
export async function retryUpload(id: string) {
  const u = await VideoUpload.findById(id).lean();
  if (!u) throw notFound('Upload');
  if (u.status !== 'FAILED') throw new AppError('CONFLICT', `Only failed uploads can be retried (this one is ${u.status.toLowerCase()}).`);
  const inspected = u.stages_done.includes('inspect');
  const downloaded = u.bytes_received >= u.size_bytes && (u.staging === 'STORAGE' || !!(await stat(tempFile(id)).catch(() => null)));
  if (u.remote_source && !inspected && !downloaded) {
    // From a link: download it again.
    await VideoUpload.updateOne({ _id: id }, { status: 'UPLOADING', error: null, last_activity_at: new Date() });
    if (u.remote_source.kind === 'MP4') await (await import('../mp4Import')).queueMp4Fetch(id);
    else await (await import('../megaImport')).queueMegaFetch(id);
  } else if (!inspected) {
    await VideoUpload.updateOne({ _id: id }, { status: 'UPLOADED', error: null });
    const { job } = await enqueueJob('upload.inspect', { uploadId: id }, { dedupeKey: `upload.inspect:${id}`, priority: 5 });
    await VideoUpload.updateOne({ _id: id }, { job_id: job._id });
  } else await queueProcessing(id);
  return (await withTitles([(await VideoUpload.findById(id).lean())!]))[0]!;
}

/** Stops an upload and deletes its temporary files. Finished episodes are not touched. */
export async function cancelUpload(id: string) {
  const u = await VideoUpload.findById(id);
  if (!u) throw notFound('Upload');
  if (u.status === 'PROCESSING') throw new AppError('CONFLICT', 'This upload is being processed; wait for it to finish or fail.');
  if (u.status !== 'READY') u.status = 'CANCELLED';
  await u.save();
  await removeTempFiles(u.toObject());
  return (await withTitles([u.toObject()]))[0]!;
}

export async function removeTempFiles(u: Pick<IVideoUpload, '_id' | 'sidecar_subtitles'> & { staging?: IVideoUpload['staging'] }) {
  if (u.staging === 'STORAGE') {
    // Not fatal: the cleanup job removes chunks left in the bucket later.
    await deleteStaged(u._id).catch((e: Error) => log.warn('Could not delete the staged video from storage', { uploadId: u._id, error: e.message }));
  }
  await rm(tempFile(u._id), { force: true });
  await rm(tempFile(u._id, 'thumb.jpg'), { force: true });
  for (const s of u.sidecar_subtitles) await rm(localPath(`${TEMP_DIR}/${s.temp_name}`), { force: true });
}

// ── Listing, statistics, storage ───────────────────────────────────────

export async function listUploads(q: { status?: UploadStatus; batchId?: string; matchStatus?: string; search?: string; page: number; limit: number }) {
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;
  if (q.batchId) filter.batch_id = q.batchId;
  if (q.matchStatus) filter['match.status'] = q.matchStatus;
  if (q.search) filter.relative_path = { $regex: q.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const [items, total] = await Promise.all([
    VideoUpload.find(filter)
      .sort({ created_at: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .lean(),
    VideoUpload.countDocuments(filter),
  ]);
  return { items: await withTitles(items), total, page: q.page, limit: q.limit };
}

export async function getUpload(id: string) {
  const u = await VideoUpload.findById(id).lean();
  if (!u) throw notFound('Upload');
  return (await withTitles([u]))[0]!;
}

export async function uploadStats() {
  const rows = await VideoUpload.aggregate<{ _id: string; n: number; bytes: number }>([{ $group: { _id: '$status', n: { $sum: 1 }, bytes: { $sum: '$size_bytes' } } }]);
  const byStatus = Object.fromEntries(rows.map((r) => [r._id, r.n]));
  return {
    byStatus,
    pending: (byStatus.UPLOADING ?? 0) + (byStatus.UPLOADED ?? 0) + (byStatus.INSPECTING ?? 0) + (byStatus.QUEUED ?? 0) + (byStatus.PROCESSING ?? 0),
    needsReview: byStatus.NEEDS_REVIEW ?? 0,
    failed: byStatus.FAILED ?? 0,
    ready: byStatus.READY ?? 0,
    uploadedBytes: rows.filter((r) => r._id === 'READY').reduce((s, r) => s + r.bytes, 0),
  };
}

async function dirSize(dir: string): Promise<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return { bytes, files };
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const sub = await dirSize(p);
      bytes += sub.bytes;
      files += sub.files;
    } else {
      bytes += (await stat(p)).size;
      files++;
    }
  }
  return { bytes, files };
}

/** Bytes per storage provider and media type, temp upload space and free disk. */
export async function storageUsage() {
  const rows = await MediaAsset.aggregate<{ _id: { sp: string; type: string }; bytes: number; n: number }>([
    { $match: { processing_status: 'READY' } },
    { $group: { _id: { sp: '$storage_provider_id', type: '$media_type' }, bytes: { $sum: '$file_size_bytes' }, n: { $sum: 1 } } },
  ]);
  const providers = new Map((await StorageProvider.find({}, { name: 1, provider_type: 1 }).lean()).map((p) => [p._id, p]));
  const byProvider = new Map<string, { id: string; name: string; type: string; bytes: number; assets: number; byMediaType: Record<string, number> }>();
  for (const r of rows) {
    const p = providers.get(r._id.sp);
    const cur = byProvider.get(r._id.sp) ?? { id: r._id.sp, name: p?.name ?? '?', type: p?.provider_type ?? '?', bytes: 0, assets: 0, byMediaType: {} };
    cur.bytes += r.bytes;
    cur.assets += r.n;
    cur.byMediaType[r._id.type] = (cur.byMediaType[r._id.type] ?? 0) + r.bytes;
    byProvider.set(r._id.sp, cur);
  }
  const temp = await dirSize(path.join(mediaRoot(), TEMP_DIR));
  let disk: { totalBytes: number; freeBytes: number } | null = null;
  try {
    const s = await statfs(mediaRoot());
    disk = { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
  } catch {
    disk = null;
  }
  return { providers: [...byProvider.values()].filter((p) => p.type !== 'OTHER' || p.bytes > 0), tempUploads: temp, disk, mediaRoot: env.streaming.mediaRoot };
}

// ── Streaming rights for uploads ───────────────────────────────────────

export async function uploadRightsStatus() {
  const p = await uploadsProvider();
  const a = p.agreement;
  return {
    providerId: p._id,
    providerName: p.name,
    active: p.is_active,
    agreement: a ? { reference: a.reference, territories: a.territories, expiresAt: a.expires_at, verifiedAt: a.verified_at } : null,
  };
}

// ── Jobs ───────────────────────────────────────────────────────────────

async function sha256File(file: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { highWaterMark: 4 * 1024 * 1024 })) {
    signal.throwIfAborted();
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

/** Can this (matched, inspected) upload go to processing without a person deciding? */
async function reviewDecision(u: IVideoUpload, manual = false): Promise<{ ok: boolean; reasons: string[] }> {
  const reasons: string[] = [];
  if (!u.match.episode_id) return { ok: false, reasons: u.match.reasons.length ? u.match.reasons : ['NO_EPISODE'] };
  if (!manual && u.match.status !== 'AUTO' && u.match.status !== 'MANUAL') reasons.push('CONFIRM_MATCH');
  // Two files for the same episode in flight.
  const clash = await VideoUpload.exists({ _id: { $ne: u._id }, 'match.episode_id': u.match.episode_id, status: { $in: ['UPLOADED', 'INSPECTING', 'NEEDS_REVIEW', 'QUEUED', 'PROCESSING'] } });
  if (clash) reasons.push('ANOTHER_UPLOAD_FOR_THIS_EPISODE');
  if (!u.replace_existing) {
    const provider = await uploadsProvider();
    const has = await StreamingAsset.exists({ episode_id: u.match.episode_id, provider_id: provider._id, availability: 'AVAILABLE', is_active: true });
    if (has) reasons.push('EPISODE_ALREADY_HAS_VIDEO');
  }
  if (manual) return { ok: !reasons.length || reasons.every((r) => r === 'CONFIRM_MATCH'), reasons: reasons.filter((r) => r !== 'CONFIRM_MATCH') };
  return { ok: !reasons.length, reasons };
}

/**
 * An earlier upload of the same file that makes this one pointless.
 * When an admin chose the episode, only that episode's latest video counts, and
 * only while it is still there: the same file may go to another episode, or be
 * sent again after its video was replaced or removed.
 */
async function findDuplicate(u: IVideoUpload) {
  const earlier = { _id: { $ne: u._id }, status: { $in: ['QUEUED', 'PROCESSING', 'READY'] as UploadStatus[] } };
  if (u.match.status !== 'MANUAL') return VideoUpload.findOne({ ...earlier, sha256: u.sha256 }, { match: 1 }).lean();
  const latest = await VideoUpload.findOne({ ...earlier, 'match.episode_id': u.match.episode_id }, { match: 1, sha256: 1, status: 1, streaming_asset_ids: 1 }).sort({ completed_at: -1, created_at: -1 }).lean();
  if (!latest || latest.sha256 !== u.sha256) return null;
  if (latest.status === 'READY' && !(await StreamingAsset.exists({ _id: { $in: latest.streaming_asset_ids }, is_active: true }))) return null;
  return latest;
}

/** upload.inspect: checksum, duplicate check, ffprobe validation, re-match, then process or ask for review. */
async function inspect(ctx: JobContext<{ uploadId: string }>) {
  const u = await VideoUpload.findById(ctx.payload.uploadId);
  if (!u) throw new NonRetryableJobError('Upload no longer exists');
  if (!['UPLOADED', 'INSPECTING'].includes(u.status)) return { skipped: u.status };
  u.status = 'INSPECTING';
  u.stage = 'inspect';
  u.attempts += 1;
  await u.save();
  const src = await openSource(u);
  try {
    await ctx.progress({ message: 'Checking the file' });
    let head: string;
    if (u.staging === 'STORAGE') {
      head = (await stagedHead(u, 512)).toString('latin1');
      u.sha256 = await stagedSha256(u, ctx.signal);
    } else {
      const file = src.path;
      const s = await stat(file).catch(() => null);
      if (!s || s.size !== u.size_bytes) throw new NonRetryableJobError('The uploaded file is missing or incomplete on the server; upload it again.');
      const fh = await open(file, 'r');
      const headBuf = Buffer.alloc(512);
      const { bytesRead } = await fh.read(headBuf, 0, 512, 0).finally(() => fh.close());
      head = headBuf.subarray(0, bytesRead).toString('latin1');
      u.sha256 = await sha256File(file, ctx.signal);
    }
    if (/^\s*(<!doctype html|<html|#EXTM3U|<\?xml|<MPD)/i.test(head)) throw new NonRetryableJobError('This is a web page or a stream playlist, not a video file.');
    const dup = await findDuplicate(u);
    await ctx.progress({ message: 'Reading the video' });
    const p = await probeDetailed(src.path).catch((e: Error) => {
      throw new NonRetryableJobError(e.message);
    });
    u.probe = {
      duration_seconds: p.durationSeconds,
      width: p.width,
      height: p.height,
      container: p.container,
      video_codec: p.videoCodec,
      frame_rate: p.frameRate,
      bitrate: p.bitrate,
      audio: p.audio,
      subtitles: p.subtitles,
    };
    u.stages_done = [...new Set([...u.stages_done, 'inspect'])];
    if (dup) {
      u.status = 'DUPLICATE';
      u.duplicate_of = dup._id;
      u.stage = null;
      u.error = dup.match.episode_id === u.match.episode_id ? 'This file is already this episode’s video.' : 'The same file was already uploaded.';
      await u.save();
      await removeTempFiles(u.toObject());
      metrics.inc('uploads_duplicates_total');
      return { duplicateOf: dup._id };
    }
    // The catalogue may have grown since the upload started (e.g. a sync finished).
    if (u.match.status !== 'MANUAL') u.match = await matchUploadPath(u.relative_path);
    await u.save();
    const decision = await reviewDecision(u.toObject());
    if (decision.ok) {
      await VideoUpload.updateOne({ _id: u._id }, { stage: null });
      await queueProcessing(u._id);
      return { next: 'process', sha256: u.sha256 };
    }
    await VideoUpload.updateOne({ _id: u._id }, { status: 'NEEDS_REVIEW', stage: null, 'match.reasons': [...new Set([...u.match.reasons, ...decision.reasons])] });
    return { next: 'review', reasons: decision.reasons };
  } catch (e) {
    const final = e instanceof NonRetryableJobError || ctx.attempt >= 3;
    await VideoUpload.updateOne({ _id: u._id }, { status: final ? 'FAILED' : 'UPLOADED', error: (e as Error).message.slice(0, 4000) });
    throw e;
  } finally {
    src.close();
  }
}

/** Where ffmpeg reads the received file: the temp file on disk, or the chunks in the bucket. */
async function openSource(u: Pick<IVideoUpload, '_id' | 'staging' | 'size_bytes' | 'chunk_size' | 'total_chunks'>) {
  if (u.staging !== 'STORAGE') return { path: tempFile(u._id), close: () => undefined, exists: async () => !!(await stat(tempFile(u._id)).catch(() => null)), throttle: undefined };
  const s = openStaged(u);
  return { path: s.url, close: s.close, exists: () => stagedExists(u), throttle: s.throttle };
}

/** Makes the processed episode playable: license and access rule for the title, published episode. */
async function makePlayable(episodeId: string) {
  const provider = await uploadsProvider();
  const episode = await AnimeEpisode.findById(episodeId).lean();
  if (!episode) return;
  const now = new Date();
  const a = provider.agreement;
  const hasLicense = await ContentLicense.exists({
    provider_id: provider._id,
    distribution_type: 'STREAMING',
    status: 'ACTIVE',
    ends_at: { $gt: now },
    $or: [
      { content_type: 'ANIME', content_id: episode.anime_id },
      { content_type: 'EPISODE', content_id: episode._id },
    ],
  });
  if (!hasLicense) {
    await ContentLicense.create({
      provider_id: provider._id,
      content_type: 'ANIME',
      content_id: episode.anime_id,
      territory_codes: a?.territories?.length ? a.territories : ['WW'],
      distribution_type: 'STREAMING',
      starts_at: new Date(now.getTime() - 60_000),
      ends_at: a?.expires_at && a.expires_at > now ? a.expires_at : new Date(now.getTime() + 10 * 365 * 86400_000),
      license_reference: `UPLOADS:${a?.reference ?? 'own-content'}`.slice(0, 255),
      status: 'ACTIVE',
    });
  }
  const hasRule = await ContentAccessRule.exists({ is_active: true, $or: [{ content_type: 'ANIME', content_id: episode.anime_id }, { content_type: 'EPISODE', content_id: episode._id }] });
  if (!hasRule) await ContentAccessRule.create({ content_type: 'ANIME', content_id: episode.anime_id, access_type: env.uploads.defaultAccess, is_active: true });
  // A creator's episode waits for its review and premiere; anything else opens now.
  const { syncTitle } = await import('../../../Creator_Services/Services/publishing');
  if (!(await syncTitle(episode.anime_id))) {
    await AnimeEpisode.updateOne({ _id: episode._id }, { is_published: true });
    await Anime.updateOne({ _id: episode.anime_id, is_published: false }, { is_published: true });
  }
  const { clearStreamingCaches, invalidateCatalogCache } = await import('../../../Content_Access_Services/Services/engine');
  clearStreamingCaches();
  invalidateCatalogCache();
}

/** upload.process: thumbnail → packages → subtitles → available. Resumes at the stage that failed. */
/** Converts one sidecar subtitle file (SRT/VTT/ASS) to WebVTT and attaches it to the episode. */
async function ingestSidecar(s: { language: string; temp_name: string; is_default: boolean }, episodeId: string, uploadedBy: string | null) {
  const vtt = localPath(`${TEMP_DIR}/${s.temp_name}.vtt`);
  try {
    await convertSubtitleToVtt(localPath(`${TEMP_DIR}/${s.temp_name}`), vtt, null);
    await ingestSubtitle({ episodeId, content: await readFile(vtt, 'utf8'), filename: `${s.language}.vtt`, languageCode: s.language, isDefault: s.is_default, uploadedBy });
  } finally {
    await rm(vtt, { force: true });
  }
}

async function processUpload(ctx: JobContext<{ uploadId: string }>) {
  const u = await VideoUpload.findById(ctx.payload.uploadId);
  if (!u) throw new NonRetryableJobError('Upload no longer exists');
  if (u.status === 'READY') return { skipped: 'READY' };
  if (!u.match.episode_id) throw new NonRetryableJobError('The upload is not matched to an episode');
  const episode = await AnimeEpisode.findById(u.match.episode_id).lean();
  if (!episode) throw new NonRetryableJobError('The matched episode no longer exists');
  const src = await openSource(u);
  const file = src.path;
  if (!(await src.exists())) {
    src.close();
    throw new NonRetryableJobError(`The uploaded file is no longer ${u.staging === 'STORAGE' ? 'in storage' : 'on the server'}; upload it again.`);
  }
  const provider = await uploadsProvider();
  const storage = await storageForNewMedia();
  const done = new Set(u.stages_done);
  const stages = ['thumbnail', 'package', 'subtitles', 'publish'] as const;
  const mark = async (stage: string, extra: Record<string, unknown> = {}) => {
    done.add(stage);
    await VideoUpload.updateOne({ _id: u._id }, { $addToSet: { stages_done: stage }, $set: extra });
  };
  await VideoUpload.updateOne({ _id: u._id }, { status: 'PROCESSING', error: null, processing_started_at: new Date(), $inc: { attempts: 1 } });
  try {
    let step = 0;
    for (const stage of stages) {
      step++;
      if (done.has(stage)) continue;
      ctx.signal.throwIfAborted();
      await VideoUpload.updateOne({ _id: u._id }, { stage });
      await ctx.progress({ current: step - 1, total: stages.length, message: stage });

      if (stage === 'thumbnail') {
        const key = `anime/${episode.anime_id}/${episode._id}/thumbnail.jpg`;
        // A frame ~15% in (past cold opens / logos), never past the end; the first frame if that fails.
        const dur = u.probe?.duration_seconds ?? 0;
        const at = dur > 30 ? Math.min(Math.max(5, dur * 0.15), 300) : dur * 0.25;
        try {
          await extractThumbnail(file, localPath(key), at);
        } catch {
          await extractThumbnail(file, localPath(key), 0);
        }
        const bytes = (await stat(localPath(key))).size;
        await moveToStorage(storage, key, { visibility: 'PUBLIC' });
        const asset = await MediaAsset.findOneAndUpdate(
          { storage_key: key },
          {
            $set: { storage_provider_id: storage._id, file_name: 'thumbnail.jpg', mime_type: 'image/jpeg', file_extension: 'jpg', file_size_bytes: bytes, media_type: 'IMAGE', processing_status: 'READY', visibility: 'PUBLIC', width: 640, uploaded_by: u.uploaded_by },
            $setOnInsert: { storage_key: key },
          },
          { upsert: true, returnDocument: 'after' },
        ).orFail();
        // A picture the creator chose stays.
        const chosen = await MediaAsset.exists({ _id: episode.thumbnail_media_id, storage_key: { $regex: '^creators/' } });
        if (!chosen) await AnimeEpisode.updateOne({ _id: episode._id }, { thumbnail_media_id: asset._id });
        await mark(stage, { thumbnail_media_id: asset._id });
      }

      if (stage === 'package') {
        // HLS (and the other configured formats) at every quality up to the source height.
        const audio = u.probe?.audio.map((a) => a.language) ?? [];
        const assets = await ingestEpisodeVideo({
          episodeId: episode._id,
          providerId: provider._id,
          sourceFile: file,
          sourceName: u.original_filename,
          // Little disk: segments go to storage as they are made.
          streamToStorage: u.staging === 'STORAGE',
          throttleSource: src.throttle,
          protocols: env.uploads.protocols,
          audioLanguages: audio.length ? audio.map((l, i) => (l === 'und' ? (i === 0 ? 'ja' : 'und') : l)) : undefined,
          ladder: UPLOAD_LADDER,
          uploadedBy: u.uploaded_by,
        });
        // The uploaded video's real length replaces AniList's nominal one.
        if (u.probe?.duration_seconds) await AnimeEpisode.updateOne({ _id: episode._id }, { duration_seconds: Math.round(u.probe.duration_seconds) });
        await mark(stage, { streaming_asset_ids: assets.map((a) => a._id) });
      }

      if (stage === 'subtitles') {
        // Subtitle files can arrive while the video is packaging: use the latest list.
        u.sidecar_subtitles = (await VideoUpload.findById(u._id, { sidecar_subtitles: 1 }).lean())?.sidecar_subtitles ?? u.sidecar_subtitles;
        const langs: string[] = [];
        const errors: string[] = [];
        const hasDefault = u.sidecar_subtitles.some((s) => s.is_default) || (await Subtitle.exists({ episode_id: episode._id, is_default: true }));
        for (const s of u.sidecar_subtitles) {
          try {
            await ingestSidecar(s, episode._id, u.uploaded_by);
            langs.push(s.language);
          } catch (e) {
            errors.push(`${s.filename}: ${(e as Error).message.split('\n')[0]}`);
          }
        }
        // Text subtitle tracks inside the video (MKV usually carries them).
        for (const t of u.probe?.subtitles ?? []) {
          if (!t.isText || t.language === 'und' || langs.includes(t.language)) continue;
          try {
            const vtt = tempFile(u._id, `s${t.index}.vtt`);
            await convertSubtitleToVtt(file, vtt, t.index);
            await ingestSubtitle({ episodeId: episode._id, content: await readFile(vtt, 'utf8'), filename: `${t.language}.vtt`, languageCode: t.language, isDefault: !hasDefault && t.isDefault, uploadedBy: u.uploaded_by });
            await rm(vtt, { force: true });
            langs.push(t.language);
          } catch (e) {
            errors.push(`embedded track ${t.index} (${t.language}): ${(e as Error).message.split('\n')[0]}`);
          }
        }
        if (errors.length) log.warn('Some subtitles were skipped', { uploadId: u._id, errors });
        await mark(stage, { subtitle_languages: langs, ...(errors.length ? { error: `Subtitles skipped: ${errors.join('; ')}`.slice(0, 4000) } : {}) });
      }

      if (stage === 'publish') {
        await makePlayable(episode._id);
        await mark(stage);
      }
    }
    await VideoUpload.updateOne({ _id: u._id }, { status: 'READY', stage: null, completed_at: new Date() });
    await removeTempFiles(u.toObject());
    metrics.inc('uploads_ready_total');
    log.info('Episode video ready', { uploadId: u._id, episodeId: episode._id });
    return { episodeId: episode._id, stages: [...done] };
  } catch (e) {
    const final = e instanceof NonRetryableJobError || ctx.attempt >= 3 || ctx.signal.aborted;
    await VideoUpload.updateOne({ _id: u._id }, { status: final ? 'FAILED' : 'QUEUED', error: (e as Error).message.slice(0, 4000) });
    throw e;
  } finally {
    src.close();
  }
}

/** uploads.cleanup: abandoned uploads and leftover temp files. */
async function cleanup(ctx: JobContext<Record<string, unknown>>) {
  const cutoff = new Date(Date.now() - env.uploads.staleHours * 3600_000);
  const stale = await VideoUpload.find({ status: 'UPLOADING', last_activity_at: { $lt: cutoff } }).lean();
  for (const u of stale) {
    await removeTempFiles(u);
    await VideoUpload.updateOne({ _id: u._id }, { status: 'EXPIRED', error: `No activity for ${env.uploads.staleHours} hours` });
  }
  // Failed uploads keep their received file for a few days so they can be retried;
  // after that it only takes storage (a whole video each).
  const failedCutoff = new Date(Date.now() - env.uploads.failedKeepDays * 86400_000);
  const oldFailed = await VideoUpload.find({ status: 'FAILED', updated_at: { $lt: failedCutoff } }).lean();
  for (const u of oldFailed) {
    ctx.signal.throwIfAborted();
    await removeTempFiles(u);
    const note = `Failed, and its file was deleted after ${env.uploads.failedKeepDays} days: upload it again.`;
    await VideoUpload.updateOne({ _id: u._id }, { status: 'EXPIRED', error: `${note} ${u.error ?? ''}`.trim().slice(0, 4000) });
  }
  // Temp files whose upload is finished, cancelled or gone.
  let orphans = 0;
  const dir = path.join(mediaRoot(), TEMP_DIR);
  const names = await readdir(dir).catch(() => [] as string[]);
  const ids = [...new Set(names.map((n) => n.split('.')[0]!))];
  const live = new Set((await VideoUpload.find({ _id: { $in: ids }, status: { $in: ACTIVE.concat(['FAILED']) } }, { _id: 1 }).lean()).map((u) => u._id));
  for (const n of names) {
    ctx.signal.throwIfAborted();
    if (!live.has(n.split('.')[0]!)) {
      await rm(path.join(dir, n), { force: true, recursive: true });
      orphans++;
    }
  }
  // Chunks in the bucket whose upload is finished, cancelled or gone.
  let orphanUploadsInStorage = 0;
  if (objectStorageConfigured()) {
    const staged = await stagedIds().catch(() => [] as string[]);
    const liveStaged = new Set((await VideoUpload.find({ _id: { $in: staged }, status: { $in: ACTIVE.concat(['FAILED']) } }, { _id: 1 }).lean()).map((u) => u._id));
    for (const id of staged) {
      ctx.signal.throwIfAborted();
      if (liveStaged.has(id)) continue;
      await deleteStaged(id).then(() => orphanUploadsInStorage++, () => undefined);
    }
  }
  return { expired: stale.length, failedExpired: oldFailed.length, orphanFilesRemoved: orphans, orphanUploadsInStorage };
}

export function registerUploadJobs() {
  registerJobHandler('upload.inspect', { run: inspect, concurrency: 2, backoffMs: (n) => 15_000 * n });
  registerJobHandler('upload.process', { run: processUpload, concurrency: env.jobs.processingConcurrency, backoffMs: (n) => 60_000 * n });
  registerJobHandler('uploads.cleanup', { run: cleanup, concurrency: 1 });
}

export function scheduleUploadJobs() {
  scheduleRecurring('uploads-cleanup', 3600_000, () => ({ type: 'uploads.cleanup', payload: {}, exclusive: true }));
}

/** Re-runs automatic matching (e.g. after a catalogue sync added the missing title). Manual matches are kept. */
export async function rematchUploads(ids?: string[]) {
  const filter: Record<string, unknown> = { status: { $in: ['UPLOADING', 'NEEDS_REVIEW'] }, 'match.status': { $ne: 'MANUAL' } };
  if (ids?.length) filter._id = { $in: ids };
  const uploads = await VideoUpload.find(filter).limit(2000);
  let improved = 0;
  let queued = 0;
  for (const u of uploads) {
    const before = u.match.status;
    u.match = await matchUploadPath(u.relative_path);
    await u.save();
    if (u.match.status !== before) improved++;
    if (u.status === 'NEEDS_REVIEW') {
      const d = await reviewDecision(u.toObject());
      if (d.ok) {
        await queueProcessing(u._id);
        queued++;
      } else await VideoUpload.updateOne({ _id: u._id }, { 'match.reasons': [...new Set([...u.match.reasons, ...d.reasons])] });
    }
  }
  return { checked: uploads.length, changed: improved, queued };
}

/** Episodes of one title with their video state, for manual matching and review. */
//                 ------------------------------- New Version --------------------------------------
/** Episodes of one title with their video state, for manual matching and review. */
export async function episodeVideoStates(animeId: string) {
  const anime = await Anime.findById(animeId, { title: 1, format: 1, season_year: 1, episode_count: 1 }).lean();
  if (!anime) throw notFound('Anime');
  const [seasons, episodes] = await Promise.all([
    AnimeSeason.find({ anime_id: animeId }, { season_number: 1 }).lean(),
    AnimeEpisode.find({ anime_id: animeId }, { episode_number: 1, title: 1, anime_season_id: 1, duration_seconds: 1 }).lean(),
  ]);
  const ids = episodes.map((e) => e._id);
  const { readyEpisodeIds } = await import('../../../Integrations_Services/Services/catalogSync');

  // Uploads, links and embeds all count here: readyEpisodeIds is the one rule the
  // admin list, the website and the app share.
  const [ready, uploads] = await Promise.all([
    readyEpisodeIds(ids),
    VideoUpload.find(
        { 'match.episode_id': { $in: ids }, status: { $nin: ['CANCELLED', 'EXPIRED', 'DUPLICATE'] } },
        { status: 1, 'match.episode_id': 1, error: 1, created_at: 1, bytes_received: 1, size_bytes: 1, 'remote_source.kind': 1, original_filename: 1, resume_at: 1 },
    )
        .sort({ created_at: 1 })
        .lean(),
  ]);
  const latest = new Map(uploads.map((u) => [u.match.episode_id!, u]));
  const seasonNo = new Map(seasons.map((s) => [s._id, s.season_number]));

  return {
    anime: { id: anime._id, title: anime.title, format: anime.format, seasonYear: anime.season_year },
    episodes: episodes
        .map((e) => {
          const up = latest.get(e._id);
          const state = ready.has(e._id)
              ? 'READY'
              : up && ['UPLOADING', 'UPLOADED', 'INSPECTING', 'QUEUED', 'PROCESSING'].includes(up.status)
                  ? 'PROCESSING'
                  : up?.status === 'FAILED'
                      ? 'FAILED'
                      : up?.status === 'NEEDS_REVIEW'
                          ? 'NEEDS_REVIEW'
                          : 'MISSING_VIDEO';
          return {
            id: e._id,
            seasonNumber: seasonNo.get(e.anime_season_id) ?? 1,
            number: e.episode_number,
            title: e.title,
            durationSeconds: e.duration_seconds,
            state,
            uploadId: up?._id ?? null,
            uploadError: up?.error ?? null,
            upload: up ? { status: up.status, source: up.remote_source?.kind ?? 'BROWSER', fileName: up.original_filename, percent: up.size_bytes ? Math.floor((up.bytes_received / up.size_bytes) * 100) : 0, resumeAt: up.status === 'UPLOADING' ? (up.resume_at ?? null) : null } : null,
          };
        })
        .sort((a, b) => a.seasonNumber - b.seasonNumber || a.number - b.number),
  };
}
//-----------------------------------------------------------------------------------------------------------

/** Quick title search for manual matching (titles, alternative titles, normalised keys). */
export async function searchTitles(q: string, limit = 15) {
  const { normalizeTitle } = await import('../../../../common/titles');
  const key = normalizeTitle(q);
  const fields = { title: 1, format: 1, season_year: 1, episode_count: 1, status: 1, alternative_titles: 1 };
  const exact = key ? await Anime.find({ title_keys: key }, fields).limit(limit).lean() : [];
  const text = await Anime.find({ $text: { $search: q } }, { ...fields, score: { $meta: 'textScore' } })
    .sort({ score: { $meta: 'textScore' } })
    .limit(limit)
    .lean();
  const prefix = key.length >= 2 ? await Anime.find({ title_keys: { $regex: `^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } }, fields).limit(limit).lean() : [];
  const seen = new Set<string>();
  return [...exact, ...prefix, ...text]
    .filter((a) => !seen.has(a._id) && seen.add(a._id))
    .slice(0, limit)
    .map((a) => ({ id: a._id, title: a.title, format: a.format, seasonYear: a.season_year, episodes: a.episode_count, status: a.status, alternativeTitles: a.alternative_titles.slice(0, 4) }));
}
