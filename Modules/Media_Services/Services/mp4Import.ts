// "Upload MP4": an episode upload whose file comes from a direct link to an MP4
// instead of the admin's browser. The server downloads it chunk by chunk, then
// the normal upload pipeline takes over (inspect, duplicate check, thumbnail,
// packaging into storage, publish), with the same streaming rights confirmation
// as any other upload. An interrupted download continues where it stopped when
// the site supports it.
import { stat } from 'node:fs/promises';
import { AppError, notFound } from '../../../common/errors';
import { BackgroundJob, NonRetryableJobError, RetryLaterError, enqueueJob, registerJobHandler, type JobContext } from '../../../infrastructure/queue/jobs';
import { logger, metrics } from '../../../infrastructure/observability';
import { AnimeEpisode } from '../../Anime_Services/Models';
import { VideoUpload } from '../Models';
import { cancelUpload, completeUpload, createUpload, reserveTempFile, tempFile, writeChunk } from './uploads/service';

const log = logger('mp4-import');
export const MP4_FETCH_JOB = 'upload.fetch_mp4';
const ATTEMPTS = 5;
/** A site that sends nothing for this long is treated as a lost connection. */
const SILENCE_MS = 60_000;
const USER_AGENT = 'MangawyStreaming/1.0';

/** What the site answered, said so an admin knows what to do. `retry` is false when trying again cannot help. */
class DownloadError extends Error {
  constructor(
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
  }
}

export function parseMp4Link(input: string) {
  const bad = (why: string) => new AppError('VALIDATION_FAILED', why, { field: 'url' });
  const text = input.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    throw bad('That is not a valid link.');
  }
  if (!/^https?:$/.test(url.protocol)) throw bad('Use a link that starts with https:// or http://.');
  if (url.username || url.password) throw bad('Remove the user name and password from the link.');
  if (/(^|\.)mega\.(nz|co\.nz|io)$/i.test(url.hostname)) throw bad('This is a MEGA link. Use “From MEGA” for it.');
  if (/\.(m3u8|mpd)$/i.test(url.pathname)) throw bad('This is a streaming playlist, not an MP4 file. Use “Add link” for it.');
  url.hash = '';
  return url;
}

function refusal(status: number) {
  if (status === 401 || status === 403) return new DownloadError(`The site refused the download (${status}). The link may have expired, or the site does not let other servers download the file.`, false);
  if (status === 404 || status === 410) return new DownloadError(`There is no file at this link (${status}). It was deleted, or the link is wrong.`, false);
  if (status === 408 || status === 429 || status >= 500) return new DownloadError(`The site is busy or not working right now (${status}).`, true);
  return new DownloadError(`The site did not send the file (${status}).`, false);
}

/** Opens the link from byte `start`. `touch` must be called whenever data arrives. */
async function openLink(url: string, start: number, opts: { end?: number; etag?: string | null; signal?: AbortSignal } = {}) {
  const quiet = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => quiet.abort(new DownloadError('The site stopped sending the file.', true)), SILENCE_MS);
  };
  const close = () => {
    clearTimeout(timer);
    quiet.abort();
  };
  touch();
  try {
    const res = await fetch(url, {
      signal: opts.signal ? AbortSignal.any([quiet.signal, opts.signal]) : quiet.signal,
      headers: { 'user-agent': USER_AGENT, 'accept-encoding': 'identity', range: `bytes=${start}-${opts.end ?? ''}`, ...(start && opts.etag ? { 'if-range': opts.etag } : {}) },
    });
    if (!res.ok) throw refusal(res.status);
    const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(res.headers.get('content-range') ?? '');
    const partial = res.status === 206 && !!range;
    const etag = res.headers.get('etag');
    return {
      res,
      touch,
      close,
      /** Where this answer begins: a site without ranges always sends the whole file. */
      from: partial ? Number(range![1]) : 0,
      size: partial ? Number(range![2]) : Number(res.headers.get('content-length') ?? 0),
      ranges: partial,
      etag: etag && !etag.startsWith('W/') ? etag : null,
    };
  } catch (e) {
    close();
    throw e;
  }
}

/** An MP4 (or MOV/M4V) begins with a length and one of these box names. */
const isMp4 = (head: Buffer) => head.length >= 8 && ['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'styp'].includes(head.toString('latin1', 4, 8));

function fileNameOf(url: URL, disposition: string | null) {
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const star = /filename\*\s*=\s*(?:utf-8)?'[^']*'([^;]+)/i.exec(disposition ?? '')?.[1];
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(disposition ?? '');
  const raw = (star && decode(star)) || plain?.[2] || plain?.[1] || decode(url.pathname.split('/').pop() ?? '') || 'video';
  const name = raw.replace(/[\\/\u0000-\u001f"]/g, '_').trim().slice(-200) || 'video';
  return /\.(mp4|m4v|mov)$/i.test(name) ? name : `${name}.mp4`;
}

/** Name, size and first bytes of the file, without downloading it. */
async function inspectLink(url: URL) {
  const link = await openLink(url.toString(), 0, { end: 63 });
  try {
    let head: Buffer = Buffer.alloc(0);
    if (link.res.body) for await (const d of link.res.body as unknown as AsyncIterable<Uint8Array>) {
      head = Buffer.concat([head, d]);
      if (head.length >= 64) break;
    }
    if (!isMp4(head)) {
      const page = /html/i.test(link.res.headers.get('content-type') ?? '') || /^\s*</.test(head.toString('latin1'));
      throw new DownloadError(page ? 'This link opens a web page, not a video file. Use the direct link of the .mp4 file.' : 'The file at this link is not an MP4 video.', false);
    }
    if (!link.size) throw new DownloadError('The site does not say how big the file is, so it cannot be imported. Download it and use “Upload video”.', false);
    return { size: link.size, etag: link.etag, name: fileNameOf(url, link.res.headers.get('content-disposition')), modified: Date.parse(link.res.headers.get('last-modified') ?? '') || 0 };
  } finally {
    link.close();
  }
}

function explain(e: unknown): { message: string; retry: boolean } {
  if (e instanceof DownloadError) return { message: e.message, retry: e.retry };
  // Our own side: no room, storage refused, bad answer from createUpload…
  if (e instanceof AppError) return { message: e.message, retry: true };
  const m = String((e as Error)?.message ?? e);
  if (/certificate|SSL|TLS/i.test(m)) return { message: 'The site has no valid security certificate, so the server does not download from it.', retry: false };
  return { message: `The site could not be reached or the connection was lost (${m.slice(0, 150)}).`, retry: true };
}

/**
 * Checks the link (is it an MP4, how big), registers the upload and starts the
 * download. An import of this episode that is still downloading from another MP4
 * link is stopped: the admin changed the link. A wrong new link changes nothing.
 */
export async function startMp4Import(episodeId: string, input: string, adminId: string, opts: { replaceExisting?: boolean } = {}) {
  if (!(await AnimeEpisode.exists({ _id: episodeId }))) throw notFound('Episode');
  const url = parseMp4Link(input);
  let file: Awaited<ReturnType<typeof inspectLink>>;
  try {
    file = await inspectLink(url);
  } catch (e) {
    throw new AppError('VALIDATION_FAILED', explain(e).message, { field: 'url' });
  }
  const remoteSource = { kind: 'MP4' as const, url: url.toString(), etag: file.etag };
  const out = await createUpload(
    { fileName: file.name, relativePath: `MP4 link/${url.host}${url.pathname}`, sizeBytes: file.size, lastModified: file.modified, episodeId, replaceExisting: opts.replaceExisting, remoteSource },
    adminId,
  );
  // The same file with a fresh link (many links expire): go on with the new one.
  if (out.resumed) await VideoUpload.updateOne({ _id: out.upload.id }, { remote_source: remoteSource, error: null });
  await queueMp4Fetch(out.upload.id);
  const replaced = await VideoUpload.find({ 'match.episode_id': episodeId, 'remote_source.kind': 'MP4', status: 'UPLOADING', _id: { $ne: out.upload.id } }, { _id: 1 }).lean();
  for (const old of replaced) await cancelUpload(old._id);
  metrics.inc('mp4_imports_started_total');
  return { ...out, host: url.host, replaced: replaced.length };
}

export async function queueMp4Fetch(uploadId: string) {
  const { job, created } = await enqueueJob(MP4_FETCH_JOB, { uploadId }, { dedupeKey: `${MP4_FETCH_JOB}:${uploadId}`, priority: 4, maxAttempts: ATTEMPTS });
  // Waiting for its next try: go on now, with the link just given.
  if (!created) await BackgroundJob.updateOne({ _id: job._id, status: 'QUEUED' }, { run_after: new Date() });
  await VideoUpload.updateOne({ _id: uploadId }, { job_id: job._id });
}

async function fetchMp4(ctx: JobContext<{ uploadId: string }>) {
  const u = await VideoUpload.findById(ctx.payload.uploadId).lean();
  if (!u) throw new NonRetryableJobError('Upload no longer exists');
  if (u.status !== 'UPLOADING') return { skipped: u.status };
  const source = u.remote_source;
  if (source?.kind !== 'MP4') throw new NonRetryableJobError('This upload has no MP4 link');
  const startOver = () => VideoUpload.updateOne({ _id: u._id }, { received_chunks: [], bytes_received: 0 });
  try {
    let have = new Set(u.received_chunks);
    // A redeploy empties the server's disk: start the file again.
    if (u.staging !== 'STORAGE' && !(await stat(tempFile(u._id)).catch(() => null))) {
      await reserveTempFile(u._id, u.size_bytes);
      await startOver();
      have = new Set();
    }
    let index = 0;
    while (have.has(index)) index++;

    while (index < u.total_chunks) {
      const before = index;
      const link = await openLink(source.url, index * u.chunk_size, { etag: source.etag, signal: ctx.signal });
      try {
        const changed = () => new DownloadError('The file at this link changed since the import started. Import the link again.', false);
        // Some sites leave the size out: then the count at the end tells.
        if (link.size && link.size !== u.size_bytes) throw changed();
        // The site sends the file from the beginning (no ranges, or the file was replaced).
        if (link.from !== index * u.chunk_size) {
          await startOver();
          index = 0;
        }
        let pending: Uint8Array[] = [];
        let bytes = 0;
        for await (const d of link.res.body as unknown as AsyncIterable<Uint8Array>) {
          link.touch();
          let data = d;
          while (data.length && index < u.total_chunks) {
            const chunkBytes = index === u.total_chunks - 1 ? u.size_bytes - index * u.chunk_size : u.chunk_size;
            const take = data.subarray(0, chunkBytes - bytes);
            pending.push(take);
            bytes += take.length;
            data = data.subarray(take.length);
            if (bytes < chunkBytes) continue;
            const body = Buffer.concat(pending, bytes);
            if (!index && !isMp4(body)) throw new DownloadError('The file at this link is not an MP4 video.', false);
            await writeChunk(u._id, index, body);
            link.touch();
            pending = [];
            bytes = 0;
            index++;
            await ctx.progress({ current: Math.min(index * u.chunk_size, u.size_bytes), total: u.size_bytes, message: 'Downloading the MP4' }).catch(() => undefined);
          }
          if (data.length) throw changed();
        }
        if (index < u.total_chunks) throw new DownloadError('The connection ended before the whole file arrived.', true);
      } catch (e) {
        // Lost half-way, but it got further: connect again and go on from there.
        const goOn = link.ranges && index > before && !ctx.signal.aborted && !(e instanceof AppError) && explain(e).retry;
        if (!goOn) throw e;
      } finally {
        link.close();
      }
    }
    await VideoUpload.updateOne({ _id: u._id, status: 'UPLOADING' }, { error: null });
    if ((await VideoUpload.findById(u._id, { status: 1 }).lean())?.status !== 'UPLOADING') return { skipped: 'cancelled' };
    await completeUpload(u._id);
    metrics.inc('mp4_imports_downloaded_total');
    log.info('Downloaded an MP4', { uploadId: u._id, bytes: u.size_bytes });
    return { bytes: u.size_bytes };
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    // Cancelled in the dashboard while downloading: nothing to report.
    const now = await VideoUpload.findById(u._id, { status: 1, remote_source: 1 }).lean();
    if (now?.status !== 'UPLOADING') return { skipped: 'cancelled' };
    // A fresh link for the same file was given meanwhile: go on with that one.
    if (now.remote_source && now.remote_source.url !== source.url) throw new RetryLaterError('The link was changed', 1000);
    const { message, retry } = explain(e);
    const final = !retry || ctx.attempt >= ATTEMPTS;
    log.warn('MP4 download failed', { uploadId: u._id, attempt: ctx.attempt, final, error: message });
    await VideoUpload.updateOne({ _id: u._id, status: 'UPLOADING' }, final ? { status: 'FAILED', error: message } : { error: `${message} It will be tried again.` });
    throw final ? new NonRetryableJobError(message) : new Error(message);
  }
}

export function registerMp4ImportJob() {
  registerJobHandler(MP4_FETCH_JOB, { run: fetchMp4, concurrency: 1, backoffMs: (n) => 30_000 * n });
}
