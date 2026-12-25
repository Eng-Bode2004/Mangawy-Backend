// Where media bytes live. LOCAL = a folder on the API server (MEDIA_ROOT);
// S3/R2/OTHER = object storage reached through a public CDN base URL.
import { mkdir, readdir, readFile, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { env } from '../../../config/env';
import { AppError } from '../../../common/errors';
import { safeFetch } from '../../../common/safeFetch';
import { StorageProvider, type IStorageProvider } from '../Models';

export const LOCAL_PROVIDER_NAME = 'Mangawy local storage';
export const OBJECT_PROVIDER_NAME = 'Mangawy object storage';

/** The folder from MEDIA_ROOT, and the one used instead when it cannot be written to. */
const configuredRoot = () => path.resolve(env.streaming.mediaRoot);
let fallback: { insteadOf: string; root: string; reason: string } | null = null;
export const mediaRoot = () => (fallback?.insteadOf === configuredRoot() ? fallback.root : configuredRoot());

/** Creates, writes and deletes a file the way an upload does; throws the real reason when that fails. */
async function assertWritable(root: string) {
  for (const dir of [root, path.join(root, '_uploads')]) {
    await mkdir(dir, { recursive: true });
    const probe = path.join(dir, `.write-check-${crypto.randomUUID()}`);
    try {
      await writeFile(probe, 'ok');
    } finally {
      await rm(probe, { force: true }).catch(() => undefined);
    }
  }
}

const errorCode = (e: unknown) => (e as { code?: string })?.code ?? 'UNKNOWN';

/** Free bytes on the disk holding `dir` (0 when unknown). */
export async function freeBytes(dir: string) {
  const s = await statfs(dir).catch(() => null);
  return s ? s.bavail * s.bsize : 0;
}
const mb = (n: number) => `${Math.floor(n / 1024 ** 2)} MB`;

/** Folders tried when MEDIA_ROOT cannot be written to (the one with the most free space wins). */
const fallbackFolders = () =>
  process.env.MEDIA_FALLBACK_ROOTS
    ? process.env.MEDIA_FALLBACK_ROOTS.split(',').map((p) => path.resolve(p.trim()))
    : [...new Set([path.join(tmpdir(), 'mangawy-media'), ...(process.platform === 'win32' ? [] : ['/var/tmp/mangawy-media']), path.join(homedir(), 'mangawy-media')])];

/**
 * Makes sure videos can be prepared, at start-up. Videos are converted on the
 * server's disk before they go to storage. When MEDIA_ROOT cannot be written to
 * (a read-only container, a folder owned by another user), the writable folder
 * with the most free space is used instead. Returns a warning when that happens;
 * throws when nothing is writable.
 */
export async function prepareMediaRoot(): Promise<string | null> {
  fallback = null;
  const wanted = configuredRoot();
  try {
    await assertWritable(wanted);
    return null;
  } catch (e) {
    let best: { root: string; free: number } | null = null;
    for (const root of fallbackFolders()) {
      if (root === wanted) continue;
      if (!(await assertWritable(root).then(() => true, () => false))) continue;
      const free = await freeBytes(root);
      if (!best || free > best.free) best = { root, free };
    }
    if (!best) throw storageError(e);
    fallback = { insteadOf: wanted, root: best.root, reason: errorCode(e) };
    return `${wanted} is not writable (${errorCode(e)}); using ${best.root} instead (${mb(best.free)} free)`;
  }
}

/** Refuses a video that cannot be prepared here: the file and its converted versions sit on this disk until they go to storage. */
export async function assertRoomFor(sizeBytes: number) {
  const free = await freeBytes(mediaRoot());
  // About the file once more for the converted qualities, plus some room for everything else.
  const needed = sizeBytes * 2 + 200 * 1024 ** 2;
  if (free > 0 && free < needed) {
    throw new AppError(
      'STORAGE_UNAVAILABLE',
      `This ${mb(sizeBytes)} video needs about ${mb(needed)} of free disk on the server while it is converted, but ${mediaRoot()} has ${mb(free)} free. ` +
        `Videos are converted on the server, then moved to storage${objectStorageConfigured() ? ' (your Thalmet storage)' : ''}. Give the backend service more disk in Thalmet (a volume), and set MEDIA_ROOT to that folder.`,
    );
  }
}

const DISK_ERRORS: Record<string, string> = {
  EACCES: 'it has no permission',
  EPERM: 'it has no permission',
  EROFS: 'the disk is read-only',
  ENOSPC: 'the disk is full',
  EDQUOT: 'the disk quota is used up',
};
/** A disk failure as an error an admin can act on; anything else is returned unchanged. */
export function storageError(e: unknown): unknown {
  const err = e as { code?: string; syscall?: string };
  if (e instanceof AppError || !err?.code || !/^E[A-Z0-9]+$/.test(err.code) || !err.syscall) return e;
  const why = DISK_ERRORS[err.code] ?? `${err.syscall} failed`;
  const fix = err.code === 'ENOSPC' || err.code === 'EDQUOT' ? 'Free some space or use a bigger volume.' : 'Attach a writable volume there, or set MEDIA_ROOT to a writable folder.';
  return new AppError('STORAGE_UNAVAILABLE', `The server could not store the video in ${mediaRoot()}: ${why} (${err.code}). ${fix}`);
}

/** Can this server store an upload right now? (shown in the dashboard) */
export async function checkMediaRoot() {
  const usingFallback = fallback?.insteadOf === configuredRoot();
  try {
    await assertWritable(mediaRoot());
    return { ok: true, path: mediaRoot(), usingFallback, bucket: objectStorageConfigured(), freeBytes: await freeBytes(mediaRoot()), message: usingFallback ? `${fallback!.insteadOf} is not writable (${fallback!.reason})` : null };
  } catch (e) {
    const err = storageError(e) as Error;
    return { ok: false, path: mediaRoot(), usingFallback, bucket: objectStorageConfigured(), freeBytes: await freeBytes(mediaRoot()), message: err.message };
  }
}

export class UnsafeKeyError extends Error {}

/** Object keys are relative, forward-slash paths without `..`, empty or hidden parts. */
export function assertSafeKey(key: string) {
  if (!key || key.length > 1024 || key.includes('\0') || key.includes('\\') || key.startsWith('/')) throw new UnsafeKeyError('Bad storage key');
  for (const part of key.split('/')) {
    if (!part || part === '.' || part === '..' || part.startsWith('.')) throw new UnsafeKeyError('Bad storage key');
  }
}

/** Absolute file path for a LOCAL key, guaranteed to stay inside MEDIA_ROOT. */
export function localPath(key: string): string {
  assertSafeKey(key);
  const root = mediaRoot();
  const full = path.resolve(root, ...key.split('/'));
  if (full !== root && !full.startsWith(root + path.sep)) throw new UnsafeKeyError('Key escapes the media root');
  return full;
}

/** The LOCAL provider row, created on first use. */
export async function localStorageProvider() {
  const found = await StorageProvider.findOne({ name: LOCAL_PROVIDER_NAME });
  if (found) return found;
  await mkdir(mediaRoot(), { recursive: true });
  return StorageProvider.findOneAndUpdate(
    { name: LOCAL_PROVIDER_NAME },
    { $setOnInsert: { name: LOCAL_PROVIDER_NAME, provider_type: 'LOCAL', configuration: {}, is_active: true } },
    { upsert: true, returnDocument: 'after' },
  ).orFail();
}

const publicBase = (p: IStorageProvider) => {
  const base = p.configuration?.public_base_url;
  return base ? base.replace(/\/+$/, '') + '/' : null;
};

/** Hosts a remote storage provider's files may be fetched from. */
export const storageHosts = (p: IStorageProvider) => {
  const base = publicBase(p);
  return base ? [new URL(base).hostname] : [];
};

/** Direct URL of a PUBLIC object on remote storage (null for LOCAL). */
export function remoteUrl(p: IStorageProvider, key: string): string | null {
  const base = publicBase(p);
  if (p.provider_type === 'LOCAL' || !base) return null;
  assertSafeKey(key);
  return base + key.split('/').map(encodeURIComponent).join('/');
}

/** Does the object exist (and how big is it)? */
export async function statObject(p: IStorageProvider, key: string, signal: AbortSignal, visibility: Visibility = 'RESTRICTED'): Promise<{ exists: boolean; size: number | null }> {
  if (isManagedBucket(p)) {
    const s3 = s3Client();
    const k = bucketKey(key, visibility);
    if (!(await s3.exists(k))) return { exists: false, size: null };
    return { exists: true, size: await s3.size(k).catch(() => null) };
  }
  if (p.provider_type === 'LOCAL') {
    try {
      const s = await stat(localPath(key));
      return { exists: s.isFile(), size: s.size };
    } catch {
      return { exists: false, size: null };
    }
  }
  const url = remoteUrl(p, key);
  if (!url) return { exists: false, size: null };
  try {
    const r = await safeFetch(url, { allowedHosts: storageHosts(p), signal, method: 'HEAD' });
    return { exists: true, size: Number(r.headers.get('content-length')) || null };
  } catch (e) {
    if ((e as { status?: number }).status === 404) return { exists: false, size: null };
    throw e;
  }
}

/** The first `maxBytes` of an object (manifests, MP4 headers). */
export async function readObject(p: IStorageProvider, key: string, signal: AbortSignal, maxBytes = 2 * 1024 * 1024, visibility: Visibility = 'RESTRICTED'): Promise<Uint8Array> {
  if (isManagedBucket(p)) return new Uint8Array(await s3Client().file(bucketKey(key, visibility)).slice(0, maxBytes).arrayBuffer());
  if (p.provider_type === 'LOCAL') {
    const buf = await readFile(localPath(key));
    return buf.subarray(0, maxBytes);
  }
  const url = remoteUrl(p, key);
  if (!url) throw new Error('Storage provider has no public_base_url');
  return (await safeFetch(url, { allowedHosts: storageHosts(p), signal, maxBytes })).body;
}

/** Creators' pictures are read through the API, wherever they are stored. */
export const creatorPictureUrl = (id: string, apiBase: string) => `${apiBase}/api/v1/media/public/creator/${id}`;

/** URL for a PUBLIC image (covers, thumbnails), or null. */
export async function publicMediaUrl(mediaId: string | null | undefined, apiBase: string): Promise<string | null> {
  if (!mediaId) return null;
  const { MediaAsset } = await import('../Models');
  const asset = await MediaAsset.findById(mediaId, { storage_provider_id: 1, storage_key: 1, visibility: 1 }).lean();
  if (!asset || asset.visibility !== 'PUBLIC') return null;
  if (asset.storage_key.startsWith('creators/')) return creatorPictureUrl(mediaId, apiBase);
  const p = await storageProviderById(asset.storage_provider_id);
  if (!p) return null;
  if (p.provider_type === 'LOCAL') return `${apiBase}/api/v1/media/public/${asset.storage_key.split('/').map(encodeURIComponent).join('/')}`;
  return remoteUrl(p, asset.storage_key);
}

const providerCache = new Map<string, { value: IStorageProvider | null; at: number }>();
export async function storageProviderById(id: string): Promise<IStorageProvider | null> {
  const hit = providerCache.get(id);
  if (hit && Date.now() - hit.at < 30_000) return hit.value;
  const value = await StorageProvider.findById(id).lean<IStorageProvider>();
  providerCache.set(id, { value, at: Date.now() });
  return value;
}

// ── Object storage (S3 / S3-compatible) ────────────────────────────────
//
// Files are made on the server (ffmpeg needs a disk), then moved to the bucket.
// Bucket layout: media/<key> for restricted files (video, subtitles; only
// reachable through signed playback links), public/<key> for images.

type Visibility = 'PUBLIC' | 'PRIVATE' | 'RESTRICTED';

export const objectStorageConfigured = () => !!(env.storage.bucket && env.storage.accessKeyId && env.storage.secretAccessKey);

let client: InstanceType<typeof Bun.S3Client> | null = null;
export function s3Client() {
  if (!objectStorageConfigured()) throw new Error('Object storage is not configured (STORAGE_BUCKET, STORAGE_ACCESS_KEY_ID, STORAGE_SECRET_ACCESS_KEY)');
  return (client ??= new Bun.S3Client({
    bucket: env.storage.bucket,
    region: env.storage.region,
    endpoint: env.storage.endpoint || `https://s3.${env.storage.region}.amazonaws.com`,
    accessKeyId: env.storage.accessKeyId,
    secretAccessKey: env.storage.secretAccessKey,
  }));
}

/** Tests: replace the client. */
export function setS3Client(c: InstanceType<typeof Bun.S3Client> | null) {
  client = c;
}

export const bucketKey = (key: string, visibility: Visibility = 'RESTRICTED') => {
  assertSafeKey(key);
  return `${visibility === 'PUBLIC' ? 'public' : 'media'}/${key}`;
};

/** The bucket this server holds credentials for (files are read with them, not through a CDN). */
export const isManagedBucket = (p: IStorageProvider) => p.provider_type !== 'LOCAL' && !!p.configuration?.bucket && p.configuration.bucket === env.storage.bucket && objectStorageConfigured();

/** The object storage provider row, created (and kept in step with the environment) on first use. */
export async function objectStorageProvider() {
  const configuration = { bucket: env.storage.bucket, region: env.storage.region, endpoint: env.storage.endpoint || null, public_base_url: env.storage.publicUrl || null };
  const p = await StorageProvider.findOneAndUpdate(
    { name: OBJECT_PROVIDER_NAME },
    { $set: { configuration, is_active: true }, $setOnInsert: { name: OBJECT_PROVIDER_NAME, provider_type: 'S3' } },
    { upsert: true, returnDocument: 'after' },
  ).orFail();
  providerCache.delete(p._id);
  return p;
}

/** Where new media goes: the bucket when configured, else the server folder. */
export async function storageForNewMedia() {
  return objectStorageConfigured() ? objectStorageProvider() : localStorageProvider();
}

const TYPES: Record<string, string> = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mpd': 'application/dash+xml',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4',
  '.ts': 'video/mp2t',
  '.aac': 'audio/aac',
  '.vtt': 'text/vtt; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};
export const contentTypeOf = (key: string) => TYPES[path.extname(key).toLowerCase()] ?? 'application/octet-stream';

async function filesUnder(dir: string, prefix: string): Promise<{ file: string; key: string }[]> {
  const out: { file: string; key: string }[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await filesUnder(full, `${prefix}/${e.name}`)));
    else out.push({ file: full, key: `${prefix}/${e.name}` });
  }
  return out;
}

/**
 * Moves a file (or a whole package folder) made under MEDIA_ROOT to the given
 * storage. Nothing to do for LOCAL. Local copies are removed once every file is
 * in the bucket, so a failed move can simply run again.
 */
export async function moveToStorage(target: IStorageProvider, key: string, opts: { visibility: Visibility; folder?: boolean }) {
  if (target.provider_type === 'LOCAL') return { files: 0, bytes: 0, keys: [] as string[] };
  if (!isManagedBucket(target)) throw new Error(`No credentials for storage "${target.name}"`);
  const s3 = s3Client();
  const local = localPath(key);
  const files = opts.folder ? await filesUnder(local, key) : [{ file: local, key }];
  let bytes = 0;
  // Segments first, the manifest last: a player never sees a manifest whose parts are missing.
  files.sort((a, b) => Number(/\.(m3u8|mpd)$/.test(a.key)) - Number(/\.(m3u8|mpd)$/.test(b.key)));
  let next = 0;
  const worker = async () => {
    for (;;) {
      const f = files[next++];
      if (!f) return;
      const size = (await stat(f.file)).size;
      await s3.write(bucketKey(f.key, opts.visibility), Bun.file(f.file), { type: contentTypeOf(f.key) });
      bytes += size;
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, files.length) }, worker));
  await rm(local, { recursive: !!opts.folder, force: true });
  return { files: files.length, bytes, keys: files.map((f) => f.key) };
}

/**
 * Deletes the objects in a stored folder that are not in `keep`: what an older
 * version of the same video left behind (a quality it no longer has, segments past
 * its new end). Returns how many were deleted.
 */
export async function pruneFolder(target: IStorageProvider, key: string, keep: Iterable<string>, opts: { visibility: Visibility }) {
  if (!isManagedBucket(target)) return 0;
  const s3 = s3Client();
  const wanted = new Set([...keep].map((k) => bucketKey(k, opts.visibility)));
  const prefix = `${bucketKey(key, opts.visibility)}/`;
  const stale: string[] = [];
  let startAfter: string | undefined;
  for (let page = 0; page < 200; page++) {
    const r = await s3.list({ prefix, maxKeys: 1000, ...(startAfter ? { startAfter } : {}) });
    const keys = (r.contents ?? []).map((c) => c.key);
    stale.push(...keys.filter((k) => !wanted.has(k)));
    if (!r.isTruncated || !keys.length) break;
    startAfter = keys[keys.length - 1];
  }
  for (let i = 0; i < stale.length; i += 50) await Promise.all(stale.slice(i, i + 50).map((k) => s3.delete(k)));
  return stale.length;
}

/** Removes a file or package from storage. Throws when storage refuses, so nothing is reported deleted that is still there. */
export async function deleteFromStorage(p: IStorageProvider, key: string, opts: { visibility: Visibility; folder?: boolean }) {
  if (p.provider_type === 'LOCAL') {
    await rm(localPath(key), { recursive: !!opts.folder, force: true });
    return;
  }
  if (!isManagedBucket(p)) throw new Error(`No credentials for storage "${p.name}"`);
  const s3 = s3Client();
  // A copy left on the server by a move that did not finish.
  await rm(localPath(key), { recursive: !!opts.folder, force: true });
  if (!opts.folder) {
    await s3.delete(bucketKey(key, opts.visibility));
    return;
  }
  const prefix = `${bucketKey(key, opts.visibility)}/`;
  for (;;) {
    const page = await s3.list({ prefix, maxKeys: 1000 });
    const keys = (page.contents ?? []).map((c) => c.key);
    if (!keys.length) return;
    for (let i = 0; i < keys.length; i += 50) await Promise.all(keys.slice(i, i + 50).map((k) => s3.delete(k)));
    if (!page.isTruncated) return;
  }
}

/** Short-lived signed URL for a restricted object (players fetch it directly). */
export const signedUrl = (key: string, seconds: number) => s3Client().presign(bucketKey(key), { expiresIn: Math.max(60, Math.min(seconds, 6 * 3600)), method: 'GET' });

/** Can this server read and write the bucket? */
export async function checkObjectStorage(): Promise<{ ok: boolean; message: string; latencyMs: number }> {
  const started = performance.now();
  try {
    const s3 = s3Client();
    const probe = `media/.health/${crypto.randomUUID()}.txt`;
    await s3.write(probe, 'ok', { type: 'text/plain' });
    const back = await s3.file(probe).text();
    await s3.delete(probe);
    return { ok: back === 'ok', message: back === 'ok' ? `Bucket ${env.storage.bucket} reachable` : 'Bucket returned other content', latencyMs: Math.round(performance.now() - started) };
  } catch (e) {
    return { ok: false, message: `Bucket not reachable: ${(e as Error).message}`, latencyMs: Math.round(performance.now() - started) };
  }
}
