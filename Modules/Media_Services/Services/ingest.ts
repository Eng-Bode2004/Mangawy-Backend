// Ingest: package a licensed source video and register the media_assets,
// media_processing_jobs, streaming_assets (and subtitles). Packages are made in
// MEDIA_ROOT, then moved to object storage when it is configured. With
// streamToStorage, HLS segments go to the bucket while ffmpeg is still making
// them, so the server's disk only ever holds a few of them.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError, notFound } from '../../../common/errors';
import { AnimeEpisode } from '../../Anime_Services/Models';
import { ContentProvider, StreamingAsset, Subtitle, type StreamProtocol } from '../../Content_Access_Services/Models';
import { MediaAsset, MediaProcessingJob } from '../Models';
import { inspectSource } from './manifests';
import { packageDash, packageHls, packageMp4, srtToVtt, type Rung } from './packager';
import { bucketKey, contentTypeOf, isManagedBucket, localPath, moveToStorage, pruneFolder, s3Client, storageForNewMedia } from './storage';
import type { IStorageProvider } from '../Models';
import { logger } from '../../../infrastructure/observability';

const log = logger('ingest');

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    total += entry.isDirectory() ? await dirSize(p) : (await stat(p)).size;
  }
  return total;
}

const sha256 = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');

const MANIFEST: Record<'HLS' | 'DASH' | 'MP4', { folder: string; file: string; mime: string; ext: string }> = {
  HLS: { folder: 'hls', file: 'master.m3u8', mime: 'application/x-mpegurl', ext: 'm3u8' },
  DASH: { folder: 'dash', file: 'manifest.mpd', mime: 'application/dash+xml', ext: 'mpd' },
  MP4: { folder: 'mp4', file: 'episode.mp4', mime: 'video/mp4', ext: 'mp4' },
};

export interface IngestOptions {
  episodeId: string;
  providerId: string;
  /** A file path, or a URL ffmpeg can read (a video kept in storage). */
  sourceFile: string;
  /** The original file name (recorded on the media asset). */
  sourceName?: string;
  /** The server's disk is small: only HLS is made, and its segments go to storage as they are finished. */
  streamToStorage?: boolean;
  /**
   * With streamToStorage: lets ingest hold back the source reader while finished
   * segments wait to be sent (a copied picture is made faster than it is uploaded).
   */
  throttleSource?: (wait: () => Promise<void>) => void;
  protocols: Array<'HLS' | 'DASH' | 'MP4'>;
  /** Audio languages in source-stream order (ISO 639-1); read from the file when omitted. */
  audioLanguages?: string[];
  ladder?: Rung[];
  uploadedBy?: string | null;
}

export async function ingestEpisodeVideo(opts: IngestOptions) {
  const episode = await AnimeEpisode.findById(opts.episodeId).lean();
  if (!episode) throw notFound('Episode');
  const provider = await ContentProvider.findById(opts.providerId).lean();
  if (!provider) throw notFound('Content provider');
  if (provider.adapter !== 'MANGAWY_STORAGE') throw new AppError('VALIDATION_FAILED', 'Only MANGAWY_STORAGE providers keep files in Mangawy storage.');
  const storage = await storageForNewMedia();
  const results = [];
  const piecewise = !!opts.streamToStorage && isManagedBucket(storage);
  // DASH and the single-file MP4 cannot be sent out piece by piece: HLS only.
  const protocols = piecewise ? (['HLS'] as const) : opts.protocols;
  if (piecewise && opts.protocols.some((p) => p !== 'HLS')) log.info('Little disk on the server: only HLS is made', { episodeId: opts.episodeId, skipped: opts.protocols.filter((p) => p !== 'HLS') });
  const sourceName = (opts.sourceName ?? path.basename(opts.sourceFile)).slice(0, 255);

  for (const protocol of protocols) {
    const m = MANIFEST[protocol];
    const folderKey = `anime/${episode.anime_id}/${episode._id}/${provider._id}/${m.folder}`;
    const key = `${folderKey}/${m.file}`;
    const asset = await MediaAsset.findOneAndUpdate(
      { storage_key: key },
      {
        $set: { processing_status: 'PROCESSING', storage_provider_id: storage._id, original_filename: sourceName, file_name: m.file, mime_type: m.mime, file_extension: m.ext, media_type: 'VIDEO', visibility: 'RESTRICTED', uploaded_by: opts.uploadedBy ?? null },
        $setOnInsert: { storage_key: key, file_size_bytes: 0 },
      },
      { upsert: true, returnDocument: 'after' },
    ).orFail();
    const job = await MediaProcessingJob.create({ media_asset_id: asset._id, job_type: `PACKAGE_${protocol}`, status: 'RUNNING', attempt_count: 1, started_at: new Date() });
    try {
      const outDir = localPath(folderKey);
      const audioLanguages = opts.audioLanguages ?? [];
      const shipper = piecewise && protocol === 'HLS' ? shipSegments(outDir, folderKey, storage) : null;
      if (shipper) opts.throttleSource?.(() => shipper.waitForRoom());
      const packaged =
        protocol === 'HLS'
          ? await packageHls(opts.sourceFile, outDir, { ladder: opts.ladder, audioLanguages }).finally(() => shipper?.stop())
          : protocol === 'DASH'
            ? await packageDash(opts.sourceFile, outDir, { ladder: opts.ladder, audioLanguages })
            : await packageMp4(opts.sourceFile, localPath(key));
      const shipped = shipper ? await shipper.finish() : 0;
      const manifestPath = localPath(key);
      const head = await readFile(manifestPath);
      const probe = inspectSource(protocol as StreamProtocol, protocol === 'MP4' ? head.subarray(0, 64) : head);
      const audio = 'audio' in packaged ? packaged.audio : packaged.info.audioLanguages.slice(0, 1);
      const maxHeight = probe.qualities[0]?.height ?? packaged.info.height;
      asset.set({
        processing_status: 'READY',
        file_size_bytes: protocol === 'MP4' ? head.length : shipped + (await dirSize(outDir)),
        width: probe.qualities[0]?.width ?? packaged.info.width,
        height: maxHeight,
        duration_seconds: packaged.info.durationSeconds,
        checksum_sha256: await sha256(manifestPath),
      });
      const moved = await moveToStorage(storage, protocol === 'MP4' ? key : folderKey, { visibility: 'RESTRICTED', folder: protocol !== 'MP4' });
      if (protocol !== 'MP4' && isManagedBucket(storage)) {
        // A video uploaded again over an older one: delete what only the old one had.
        const removed = await pruneFolder(storage, folderKey, [...(shipper?.keys ?? []), ...moved.keys], { visibility: 'RESTRICTED' }).catch((e: Error) => {
          log.warn('Could not delete the older version\'s leftover files', { episodeId: opts.episodeId, error: e.message });
          return 0;
        });
        if (removed) log.info('Deleted files left by the older version', { episodeId: opts.episodeId, protocol, files: removed });
      }
      await asset.save();
      await MediaProcessingJob.updateOne({ _id: job._id }, { status: 'COMPLETED', completed_at: new Date() });
      const streaming = await StreamingAsset.findOneAndUpdate(
        { media_asset_id: asset._id },
        {
          $set: {
            episode_id: episode._id,
            provider_id: provider._id,
            protocol,
            resolution: maxHeight ? `${maxHeight}p` : null,
            language_code: audio[0] ?? 'und',
            audio_languages: probe.audioLanguages.length ? probe.audioLanguages : audio,
            qualities: probe.qualities.length ? probe.qualities : [{ label: `${maxHeight}p`, height: maxHeight, width: packaged.info.width, bandwidth: null }],
            availability: 'AVAILABLE',
            last_checked_at: new Date(),
            consecutive_failures: 0,
          },
          $setOnInsert: { is_active: true, priority: protocol === 'MP4' ? 20 : 50 },
        },
        { upsert: true, returnDocument: 'after' },
      ).orFail();
      if (!episode.duration_seconds && packaged.info.durationSeconds) await AnimeEpisode.updateOne({ _id: episode._id }, { duration_seconds: packaged.info.durationSeconds });
      results.push(streaming.toObject());
    } catch (e) {
      await MediaAsset.updateOne({ _id: asset._id }, { processing_status: 'FAILED' });
      await MediaProcessingJob.updateOne({ _id: job._id }, { status: 'FAILED', error_message: (e as Error).message.slice(0, 4000), completed_at: new Date() });
      throw e;
    }
  }
  return results;
}

/**
 * Sends finished HLS segments (seg_NNN.m4s) to the bucket while ffmpeg works,
 * and deletes them from the disk. A segment is finished once the next one of the
 * same quality exists, or ffmpeg has ended. Playlists and init files are small
 * and go last, with the rest of the folder (moveToStorage).
 */
function shipSegments(outDir: string, folderKey: string, storage: IStorageProvider) {
  if (!isManagedBucket(storage)) throw new Error(`No credentials for storage "${storage.name}"`);
  let bytes = 0;
  let running = true;
  let failure: unknown = null;
  /** Storage keys written. */
  const keys = new Set<string>();
  /** Finished segments still on the disk, per quality folder. */
  const finished = async (all: boolean) => {
    const out: { dir: string; name: string; segs: string[] }[] = [];
    const variants = await readdir(outDir, { withFileTypes: true }).catch(() => []);
    for (const v of variants) {
      if (!v.isDirectory()) continue;
      const dir = path.join(outDir, v.name);
      const segs = (await readdir(dir).catch(() => [] as string[]))
        .map((n) => ({ n, i: /^seg_(\d+)\.m4s$/.exec(n)?.[1] }))
        .filter((s): s is { n: string; i: string } => !!s.i)
        .sort((a, b) => Number(a.i) - Number(b.i))
        .map((s) => s.n);
      out.push({ dir, name: v.name, segs: all ? segs : segs.slice(0, -1) });
    }
    return out;
  };
  /** Sends what is finished; returns how many segments went. */
  const sweep = async (all: boolean) => {
    let sent = 0;
    for (const v of await finished(all)) {
      const dir = v.dir;
      for (let k = 0; k < v.segs.length; k += 4) {
        await Promise.all(
          v.segs.slice(k, k + 4).map(async (n) => {
            const file = path.join(dir, n);
            const size = (await stat(file)).size;
            const key = `${folderKey}/${v.name}/${n}`;
            await s3Client().write(bucketKey(key), Bun.file(file), { type: contentTypeOf(key) });
            await rm(file, { force: true });
            keys.add(key);
            bytes += size;
            sent++;
          }),
        );
      }
    }
    return sent;
  };
  const loop = (async () => {
    while (running) {
      let sent = 0;
      try {
        sent = await sweep(false);
      } catch (e) {
        // Tried again on the next round; remembered in case it keeps failing.
        failure = e;
      }
      // Straight on while there is work; a short rest when ffmpeg has nothing new.
      if (running && !sent) await Bun.sleep(300);
    }
  })();
  return {
    keys,
    stop() {
      running = false;
    },
    /**
     * Resolves once the finished segments waiting on the disk are under
     * UPLOAD_DISK_BACKLOG_BYTES (24 MB), or after a minute at most: the source
     * reader must not go quiet for long.
     */
    async waitForRoom() {
      const limit = Number(process.env.UPLOAD_DISK_BACKLOG_BYTES ?? 24 * 1024 ** 2);
      const until = Date.now() + 60_000;
      while (running && Date.now() < until) {
        let waiting = 0;
        for (const v of await finished(false)) for (const n of v.segs) waiting += (await stat(path.join(v.dir, n)).catch(() => null))?.size ?? 0;
        if (waiting <= limit) return;
        await Bun.sleep(200);
      }
    },
    /** After ffmpeg finished: the last segments, then the total sent. */
    async finish() {
      running = false;
      await loop;
      try {
        await sweep(true);
      } catch (e) {
        throw failure ?? e;
      }
      return bytes;
    },
  };
}

/** Stores a subtitle track (WebVTT, or SRT converted to WebVTT) for an episode. */
export async function ingestSubtitle(opts: { episodeId: string; content: string; filename?: string; languageCode: string; isDefault?: boolean; isOfficial?: boolean; uploadedBy?: string | null }) {
  const episode = await AnimeEpisode.findById(opts.episodeId).lean();
  if (!episode) throw notFound('Episode');
  let text = opts.content.replace(/^\uFEFF/, '');
  const name = (opts.filename ?? '').toLowerCase();
  if (name.endsWith('.ass') || name.endsWith('.ssa') || text.startsWith('[Script Info]')) {
    throw new AppError('VALIDATION_FAILED', 'ASS/SSA subtitles cannot be played in browsers; convert them to WebVTT or SRT first.', { field: 'content' });
  }
  if (!text.startsWith('WEBVTT')) {
    if (/^\d+\s*\r?\n\d\d:\d\d:\d\d,\d{3} --> /m.test(text)) text = srtToVtt(text);
    else throw new AppError('VALIDATION_FAILED', 'Subtitles must be WebVTT or SRT.', { field: 'content' });
  }
  if (!/\d\d:\d\d\.\d{3} --> /.test(text)) throw new AppError('VALIDATION_FAILED', 'The subtitle file has no cues.', { field: 'content' });
  const lang = opts.languageCode.toLowerCase();
  const official = opts.isOfficial ?? true;
  const storage = await storageForNewMedia();
  const key = `anime/${episode.anime_id}/${episode._id}/subs/${lang}${official ? '' : '-community'}.vtt`;
  const file = localPath(key);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
  await moveToStorage(storage, key, { visibility: 'RESTRICTED' });
  const bytes = Buffer.byteLength(text);
  const asset = await MediaAsset.findOneAndUpdate(
    { storage_key: key },
    {
      $set: { storage_provider_id: storage._id, original_filename: opts.filename?.slice(0, 255) ?? null, file_name: path.basename(key), mime_type: 'text/vtt', file_extension: 'vtt', file_size_bytes: bytes, media_type: 'DOCUMENT', processing_status: 'READY', visibility: 'RESTRICTED', checksum_sha256: createHash('sha256').update(text).digest('hex'), uploaded_by: opts.uploadedBy ?? null },
      $setOnInsert: { storage_key: key },
    },
    { upsert: true, returnDocument: 'after' },
  ).orFail();
  if (opts.isDefault) await Subtitle.updateMany({ episode_id: episode._id }, { is_default: false });
  return Subtitle.findOneAndUpdate(
    { episode_id: episode._id, language_code: lang, is_official: official },
    { $set: { media_asset_id: asset._id, format: 'VTT', is_default: !!opts.isDefault } },
    { upsert: true, returnDocument: 'after' },
  ).orFail();
}
