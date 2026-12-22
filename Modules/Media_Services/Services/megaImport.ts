// "Import from MEGA": an episode upload whose file comes from a MEGA link
// instead of the admin's browser. The server downloads and decrypts it (megajs),
// then the normal upload pipeline takes over: inspect, duplicate check,
// thumbnail, HLS/MP4 packaging into storage, publish. Uploaded videos still need
// the streaming rights confirmation like any other upload.
import { createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { API, File as MegaFile } from 'megajs';
import { AppError, notFound } from '../../../common/errors';
import { NonRetryableJobError, RetryLaterError, enqueueJob, registerJobHandler, type JobContext } from '../../../infrastructure/queue/jobs';
import { logger, metrics } from '../../../infrastructure/observability';
import { AnimeEpisode } from '../../Anime_Services/Models';
import { VideoUpload } from '../Models';
import { putChunk } from './uploads/staging';
import { completeUpload, createUpload, reserveTempFile, tempFile } from './uploads/service';

const log = logger('mega-import');
export const MEGA_FETCH_JOB = 'upload.fetch_mega';

/** Tests point this at a stand-in MEGA server. */
let api: API | null = null;
export function setMegaApi(a: API | null) {
  api = a;
}
const megaFile = (url: string) => MegaFile.fromURL(url, api ? { api } : {});

/**
 * Accepts mega.nz/file/<id>#<key>, mega.nz/embed/<id>#<key>, and the older
 * mega.nz/#!<id>!<key> and embed#!<id>!<key>. Returns the canonical file link.
 */
export function parseMegaLink(input: string) {
  const bad = (why: string) => new AppError('VALIDATION_FAILED', why, { field: 'url' });
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`);
  } catch {
    throw bad('That is not a valid link.');
  }
  if (!/^(www\.)?mega\.(nz|co\.nz|io)$/i.test(url.hostname)) throw bad('This is not a MEGA link (mega.nz).');
  const path = url.pathname.replace(/\/+$/, '');
  if (/^\/(folder|fm)\b/.test(path) || url.hash.startsWith('#F!')) throw bad('This is a MEGA folder link. Open the folder in MEGA, choose the video and copy the link of that file.');
  let fileId = '';
  let key = '';
  const modern = /^\/(file|embed)\/([A-Za-z0-9_-]+)$/.exec(path);
  if (modern) {
    fileId = modern[2]!;
    key = url.hash.replace(/^#!?/, '');
  } else {
    const legacy = /^#!([A-Za-z0-9_-]+)!([A-Za-z0-9_-]+)$/.exec(url.hash);
    if (legacy) [, fileId, key] = legacy as unknown as [string, string, string];
  }
  if (!fileId) throw bad('Use the link of one MEGA file: mega.nz/file/… or mega.nz/embed/….');
  if (!/^[A-Za-z0-9_-]{8}$/.test(fileId)) throw bad('The file id in this MEGA link looks wrong. Copy the link again.');
  if (!key) throw bad('This MEGA link has no key (the part after #). Copy the link with its key, or paste the key at the end after #.');
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw bad('The key in this MEGA link (the part after #) is incomplete. Copy the whole link again.');
  return { fileId, key, url: `https://mega.nz/file/${fileId}#${key}` };
}

const MINUTE = 60_000;
/** Longest single wait for MEGA's limit; if it is still used up then, the import waits again. */
const LONGEST_WAIT = 12 * 60 * MINUTE;
/**
 * How often an import may meet the limit without getting further before it is given up.
 * On the server's disk a download starts from the beginning each time, so it gets fewer.
 */
const WAITS = { STORAGE: 6, DISK: 3 };

/**
 * MEGA's answers, said so an admin knows what to do. `retry` is false when trying again soon cannot help;
 * `waitMs` is set when MEGA's download limit is used up: how long until it resets.
 */
function explain(e: unknown): { message: string; retry: boolean; waitMs?: number } {
  const m = String((e as Error)?.message ?? e);
  const limit = /Bandwidth limit reached: (\d+)?/.exec(m);
  if (limit?.[1]) return { message: `MEGA's free download limit for this server is used up. It resets in about ${Math.max(1, Math.round(Number(limit[1]) / 60))} minutes; try again then.`, retry: false, waitMs: Number(limit[1]) * 1000 };
  // MEGA did not say for how long.
  if (limit || /EOVERQUOTA|\(-17\)/.test(m)) return { message: "MEGA's download limit for this server is used up. Try again in a few hours.", retry: false, waitMs: 60 * MINUTE };
  if (/ENOENT|\(-9\)/.test(m)) return { message: 'MEGA says this file does not exist. It was deleted, or the link is wrong.', retry: false };
  if (/EBLOCKED|\(-16\)/.test(m)) return { message: 'MEGA has blocked this file, so it cannot be downloaded.', retry: false };
  if (/EKEY|\(-14\)|decrypt|MAC verification/i.test(m)) return { message: 'The file could not be decrypted: the key in the link (after #) does not match. Copy the whole link again.', retry: false };
  if (/EAGAIN|\(-3\)|ETOOMANY|\(-6\)|ETEMPUNAVAIL|\(-18\)|rate limit|ETIMEDOUT|ECONNRESET|fetch failed|socket/i.test(m)) return { message: `MEGA did not answer properly (${m.slice(0, 150)}). It will be tried again.`, retry: true };
  return { message: `Download from MEGA failed: ${m.slice(0, 300)}`, retry: true };
}

async function attributes(url: string) {
  const f = megaFile(url);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      f.loadAttributes(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('ETIMEDOUT: MEGA took too long to answer')), 30_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (f.directory) throw new AppError('VALIDATION_FAILED', 'This is a MEGA folder. Use the link of one video file.', { field: 'url' });
  // The name is encrypted with the key: unreadable means the key in the link is wrong.
  if (!f.name) throw new Error('EKEY (-14): the key does not open this file');
  return f;
}

/** Checks the link with MEGA (name and size), registers the upload and starts the download. */
export async function startMegaImport(episodeId: string, link: string, adminId: string, opts: { replaceExisting?: boolean } = {}) {
  const episode = await AnimeEpisode.findById(episodeId).lean();
  if (!episode) throw notFound('Episode');
  const { fileId, url } = parseMegaLink(link);
  let f: MegaFile;
  try {
    f = await attributes(url);
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError('VALIDATION_FAILED', explain(e).message, { field: 'url' });
  }
  const name = (f.name ?? `${fileId}.mp4`).replace(/[\\/]/g, '_');
  if (!f.size) throw new AppError('VALIDATION_FAILED', 'This MEGA file is empty.', { field: 'url' });
  const out = await createUpload(
    { fileName: name, relativePath: `MEGA/${name}`, sizeBytes: f.size, lastModified: f.timestamp ?? 0, episodeId, replaceExisting: opts.replaceExisting, remoteSource: { kind: 'MEGA', url } },
    adminId,
  );
  await queueMegaFetch(out.upload.id);
  metrics.inc('mega_imports_started_total');
  return { ...out, fileId };
}

export async function queueMegaFetch(uploadId: string) {
  const { job } = await enqueueJob(MEGA_FETCH_JOB, { uploadId }, { dedupeKey: `${MEGA_FETCH_JOB}:${uploadId}`, priority: 4, maxAttempts: 3 });
  await VideoUpload.updateOne({ _id: uploadId }, { job_id: job._id });
}

async function fetchFromMega(ctx: JobContext<{ uploadId: string }>) {
  const u = await VideoUpload.findById(ctx.payload.uploadId).lean();
  if (!u) throw new NonRetryableJobError('Upload no longer exists');
  if (u.status !== 'UPLOADING') return { skipped: u.status };
  if (u.remote_source?.kind !== 'MEGA') throw new NonRetryableJobError('This upload has no MEGA link');
  const file = tempFile(u._id);
  const inStorage = u.staging === 'STORAGE';
  // The wait for MEGA's limit is over.
  if (u.resume_at) await VideoUpload.updateOne({ _id: u._id }, { resume_at: null, error: null, last_activity_at: new Date() });
  try {
    // A redeploy empties the server's disk: start the file again.
    if (!inStorage && !(await stat(file).catch(() => null))) await reserveTempFile(u._id, u.size_bytes);
    const f = await attributes(u.remote_source.url);
    if (f.size !== u.size_bytes) throw new NonRetryableJobError('The file on MEGA changed since the import started. Import the link again.');
    if (inStorage) {
      const received = await downloadToStorage(f, u, ctx);
      if (received === null) return { skipped: 'cancelled' };
      await completeUpload(u._id);
      metrics.inc('mega_imports_downloaded_total');
      log.info('Downloaded from MEGA into storage', { uploadId: u._id, bytes: received });
      return { bytes: received };
    }

    const download = f.download({ maxConnections: 4 });
    const stop = () => download.destroy(new Error('Cancelled'));
    ctx.signal.addEventListener('abort', stop, { once: true });
    let received = 0;
    let saved = Date.now();
    download.on('data', (d: Buffer) => {
      received += d.length;
      if (Date.now() - saved < 2000) return;
      saved = Date.now();
      void (async () => {
        // Cancelled in the dashboard: stop downloading.
        const now = await VideoUpload.findOneAndUpdate({ _id: u._id, status: 'UPLOADING' }, { bytes_received: received, last_activity_at: new Date() }, { projection: { _id: 1 } }).lean();
        if (!now) stop();
        await ctx.progress({ current: received, total: u.size_bytes, message: 'Downloading from MEGA' }).catch(() => undefined);
      })();
    });
    try {
      await pipeline(download, createWriteStream(file, { flags: 'r+' }));
    } finally {
      ctx.signal.removeEventListener('abort', stop);
    }
    if (received !== u.size_bytes) throw new Error(`Only ${received} of ${u.size_bytes} bytes arrived`);
    const still = await VideoUpload.findOneAndUpdate(
      { _id: u._id, status: 'UPLOADING' },
      { bytes_received: received, received_chunks: Array.from({ length: u.total_chunks }, (_, i) => i), error: null, last_activity_at: new Date() },
    ).lean();
    if (!still) return { skipped: 'cancelled' };
    await completeUpload(u._id);
    metrics.inc('mega_imports_downloaded_total');
    log.info('Downloaded from MEGA', { uploadId: u._id, bytes: received });
    return { bytes: received };
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    // Cancelled in the dashboard while downloading: nothing to report.
    const now = await VideoUpload.findById(u._id, { status: 1, bytes_received: 1 }).lean();
    if (now?.status !== 'UPLOADING') return { skipped: 'cancelled' };
    const { message, retry, waitMs } = e instanceof NonRetryableJobError ? { message: e.message, retry: false } : explain(e);
    if (waitMs !== undefined) await waitForMega(ctx, u, now.bytes_received, waitMs);
    const final = !retry || ctx.attempt >= 3;
    log.warn('MEGA download failed', { uploadId: u._id, attempt: ctx.attempt, final, error: String((e as Error)?.message ?? e).slice(0, 300) });
    await VideoUpload.updateOne({ _id: u._id, status: 'UPLOADING' }, final ? { status: 'FAILED', error: message } : { error: message });
    throw final ? new NonRetryableJobError(message) : e;
  }
}

/** MEGA's download limit is used up: the import waits until it resets and then continues. Always throws. */
async function waitForMega(ctx: JobContext<{ uploadId: string }>, u: { _id: string; staging: 'DISK' | 'STORAGE' }, received: number, waitMs: number): Promise<never> {
  const before = (ctx.checkpoint ?? { waits: 0, received: 0 }) as { waits: number; received: number };
  const further = u.staging === 'STORAGE' && received > before.received;
  const waits = further ? 1 : before.waits + 1;
  if (waits > WAITS[u.staging]) {
    const message = `MEGA's free download limit stopped this import ${waits} times without it getting further. Upload the video from your computer instead, or press Retry later.`;
    log.warn('MEGA import given up at the download limit', { uploadId: u._id, waits });
    await VideoUpload.updateOne({ _id: u._id, status: 'UPLOADING' }, { status: 'FAILED', error: message });
    throw new NonRetryableJobError(message);
  }
  await ctx.saveCheckpoint({ waits, received });
  // A minute more than MEGA says, so that the limit is really over.
  const delay = Math.min(waitMs + MINUTE, LONGEST_WAIT);
  const message = "MEGA's free download limit for this server is used up. The import continues by itself when it resets.";
  await VideoUpload.updateOne({ _id: u._id, status: 'UPLOADING' }, { error: message, resume_at: new Date(Date.now() + delay), last_activity_at: new Date() });
  metrics.inc('mega_imports_waited_total');
  throw new RetryLaterError(message, delay);
}

/**
 * Downloads into the storage bucket, one chunk object at a time, so nothing
 * large is kept on the server. Chunks already stored by an earlier attempt are
 * kept: the download continues after the last one. Returns null when cancelled.
 */
async function downloadToStorage(f: MegaFile, u: { _id: string; size_bytes: number; chunk_size: number; total_chunks: number; received_chunks: number[] }, ctx: JobContext<{ uploadId: string }>) {
  const have = new Set(u.received_chunks);
  let index = 0;
  while (index < u.total_chunks && have.has(index)) index++;
  if (index >= u.total_chunks) return u.size_bytes;
  const download = f.download({ maxConnections: 4, ...(index ? { start: index * u.chunk_size } : {}) });
  const stop = () => download.destroy(new Error('Cancelled'));
  ctx.signal.addEventListener('abort', stop, { once: true });
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let received = index * u.chunk_size;
  const flush = async () => {
    const body = Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    await putChunk(u._id, index, body);
    received += body.length;
    const now = await VideoUpload.findOneAndUpdate(
      { _id: u._id, status: 'UPLOADING' },
      { $addToSet: { received_chunks: index }, $set: { bytes_received: received, last_activity_at: new Date(), error: null } },
      { projection: { _id: 1 } },
    ).lean();
    index++;
    await ctx.progress({ current: received, total: u.size_bytes, message: 'Downloading from MEGA' }).catch(() => undefined);
    return !!now;
  };
  try {
    for await (const d of download as AsyncIterable<Buffer>) {
      let data = d;
      while (data.length) {
        const chunkBytes = index === u.total_chunks - 1 ? u.size_bytes - index * u.chunk_size : u.chunk_size;
        const take = data.subarray(0, chunkBytes - pendingBytes);
        pending.push(take);
        pendingBytes += take.length;
        data = data.subarray(take.length);
        if (pendingBytes < chunkBytes) continue;
        // Cancelled in the dashboard: stop downloading.
        if (!(await flush())) {
          stop();
          return null;
        }
      }
    }
  } finally {
    ctx.signal.removeEventListener('abort', stop);
  }
  if (pendingBytes) throw new Error(`The download ended inside part ${index}`);
  if (received !== u.size_bytes) throw new Error(`Only ${received} of ${u.size_bytes} bytes arrived`);
  return received;
}

export function registerMegaImportJob() {
  registerJobHandler(MEGA_FETCH_JOB, { run: fetchFromMega, concurrency: 1, backoffMs: (n) => 60_000 * n });
}
