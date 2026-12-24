// App updates. The admin's browser sends the APK in parts; the parts stay as they
// are in storage (bucket, else MEDIA_ROOT) and a download reads them one after
// another, so the server never needs disk or memory for the whole file.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError, notFound } from '../../../common/errors';
import type { IStorageProvider } from '../../Media_Services/Models';
import { bucketKey, deleteFromStorage, localPath, readObject, s3Client, storageError, storageForNewMedia, storageProviderById } from '../../Media_Services/Services/storage';
import { AppRelease, type IAppRelease } from '../Models';
import { NotAnApk, readApk, type ApkInfo } from './apk';

export const PACKAGE_NAME = 'com.mangawy.mangawy';
export const PART_BYTES = 2 * 1024 * 1024;
export const MAX_APK_BYTES = 500 * 1024 * 1024;
/** An upload nobody continued for this long is thrown away when another one starts. */
const ABANDONED_AFTER_MS = 3600_000;
const STORAGE_WAIT_MS = 30_000;

const folder = (id: string) => `app-releases/${id}`;
const partKey = (id: string, index: number) => `${folder(id)}/${String(index).padStart(5, '0')}`;
const partsOf = (r: Pick<IAppRelease, 'size_bytes' | 'part_bytes'>) => Math.ceil(r.size_bytes / r.part_bytes);
const partLength = (r: Pick<IAppRelease, 'size_bytes' | 'part_bytes'>, i: number) => Math.min(r.part_bytes, r.size_bytes - i * r.part_bytes);
const refuse = (message: string, reason: string) => new AppError('VALIDATION_FAILED', message, { field: 'file', details: { reason } });

const fileOf = (r: Pick<IAppRelease, '_id' | 'version_name'>) => `/media/public/app/${r._id}/Mangawy-${(r.version_name ?? '').replace(/[^\w.-]+/g, '_')}.apk`;
export const downloadUrl = (r: Pick<IAppRelease, '_id' | 'version_name'>, apiBase: string) => `${apiBase}/api/v1${fileOf(r)}`;

export function releaseDto(r: IAppRelease, apiBase: string) {
  return {
    id: r._id,
    status: r.status,
    version: r.version_name,
    build: r.build,
    minSdk: r.min_sdk,
    forced: r.forced,
    notes: r.notes,
    notesAr: r.notes_ar,
    fileName: r.file_name,
    sizeBytes: r.size_bytes,
    sentBytes: r.received_parts.reduce((sum, i) => sum + partLength(r, i), 0),
    downloads: r.download_count,
    url: r.status === 'UPLOADING' ? null : downloadUrl(r, apiBase),
    createdAt: r.created_at,
    publishedAt: r.published_at,
  };
}

// ── For phones ──────────────────────────────────────────────────────────

/**
 * The newest update for a phone that runs `build` on Android `sdk`, or null.
 * It is forced when any update the phone has not installed yet is forced, so a
 * later optional one does not let people keep the version that had to go.
 */
export async function updateFor(build: number, sdk: number) {
  const newer = await AppRelease.find({ status: 'PUBLISHED', build: { $gt: build }, min_sdk: { $lte: sdk } }).sort({ build: -1 }).lean<IAppRelease[]>();
  return newer[0] ? { release: newer[0], forced: newer.some((r) => r.forced) } : null;
}

export const latestRelease = () => AppRelease.findOne({ status: 'PUBLISHED' }).sort({ build: -1 }).lean<IAppRelease>();
/** Also READY ones: the admin can try the file on a phone before publishing it. */
export const downloadable = (id: string) => AppRelease.findOne({ _id: id, status: { $ne: 'UPLOADING' } }).lean<IAppRelease>();
export const countDownload = (id: string) => AppRelease.updateOne({ _id: id }, { $inc: { download_count: 1 } }, { timestamps: false });

async function storageOf(r: Pick<IAppRelease, 'storage_provider_id'>) {
  const p = await storageProviderById(r.storage_provider_id);
  if (!p) throw new AppError('STORAGE_UNAVAILABLE', 'The storage of this file is gone.');
  return p;
}

/** One part, tried three times. */
async function readPart(p: IStorageProvider, r: Pick<IAppRelease, '_id' | 'size_bytes' | 'part_bytes'>, index: number) {
  const length = partLength(r, index);
  for (let attempt = 1; ; attempt++) {
    try {
      const bytes = await readObject(p, partKey(r._id, index), AbortSignal.timeout(STORAGE_WAIT_MS), length);
      if (bytes.length !== length) throw new Error(`part ${index}: got ${bytes.length} of ${length} bytes`);
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
    } catch (e) {
      if (attempt >= 3) throw e;
      await Bun.sleep(400 * attempt);
    }
  }
}

/** Bytes [start, end) of the APK, part by part. */
export async function* readBytes(r: IAppRelease, start: number, end: number): AsyncGenerator<Buffer> {
  const p = await storageOf(r);
  for (let pos = start; pos < end; ) {
    const i = Math.floor(pos / r.part_bytes);
    const from = pos - i * r.part_bytes;
    const bytes = (await readPart(p, r, i)).subarray(from, from + end - pos);
    yield bytes;
    pos += bytes.length;
  }
}

// ── For the admin ───────────────────────────────────────────────────────

export const listReleases = () => AppRelease.find().sort({ created_at: -1 }).limit(100).lean<IAppRelease[]>();

export async function startUpload(input: { fileName: string; sizeBytes: number; fileKey: string }, adminId: string) {
  const uploading = await AppRelease.find({ status: 'UPLOADING' }).lean<IAppRelease[]>();
  const same = uploading.find((r) => r.file_key === input.fileKey && r.size_bytes === input.sizeBytes);
  for (const r of uploading) if (r !== same && Date.now() - r.updated_at.getTime() > ABANDONED_AFTER_MS) await removeRelease(r._id).catch((e) => console.error('[app] could not remove an old upload', e));
  if (same) return same;
  const storage = await storageForNewMedia();
  const r = await AppRelease.create({ file_name: input.fileName, size_bytes: input.sizeBytes, file_key: input.fileKey, part_bytes: PART_BYTES, storage_provider_id: storage._id, created_by: adminId });
  return r.toObject() as IAppRelease;
}

const uploadingRelease = async (id: string) => {
  const r = await AppRelease.findOne({ _id: id, status: 'UPLOADING' }).lean<IAppRelease>();
  if (!r) throw notFound('Upload');
  return r;
};

export async function savePart(id: string, index: number, bytes: Buffer, sha256: string | undefined) {
  const r = await uploadingRelease(id);
  if (index >= partsOf(r)) throw refuse('This part is outside the file.', 'PART');
  if (bytes.length !== partLength(r, index)) throw refuse(`Part ${index} should have ${partLength(r, index)} bytes, not ${bytes.length}.`, 'PART');
  if (sha256 && new Bun.CryptoHasher('sha256').update(bytes).digest('hex') !== sha256.toLowerCase()) throw new AppError('STORAGE_UNAVAILABLE', 'A part arrived damaged. Try again.');
  const p = await storageOf(r);
  const key = partKey(id, index);
  try {
    if (p.provider_type === 'LOCAL') {
      await mkdir(path.dirname(localPath(key)), { recursive: true });
      await writeFile(localPath(key), bytes);
    } else {
      await s3Client().write(bucketKey(key), bytes, { type: 'application/octet-stream' });
    }
  } catch (e) {
    console.error('[app] could not store a part', e);
    const known = storageError(e);
    throw known instanceof AppError ? known : new AppError('STORAGE_UNAVAILABLE', 'The storage did not take the file. Try again.');
  }
  await AppRelease.updateOne({ _id: id, status: 'UPLOADING' }, { $addToSet: { received_parts: index } });
}

/** Everything arrived: reads the version from the APK. A file phones could not install is thrown away. */
export async function finishUpload(id: string) {
  const r = await uploadingRelease(id);
  const missing = partsOf(r) - r.received_parts.length;
  if (missing > 0) throw new AppError('CONFLICT', `${missing} parts of the file have not arrived yet.`);
  try {
    const apk = await readApk(r.size_bytes, async (start, end) => {
      const parts: Buffer[] = [];
      for await (const b of readBytes(r, start, end)) parts.push(b);
      return Buffer.concat(parts);
    }).catch((e) => {
      throw e instanceof NotAnApk ? refuse('This file is not a working APK. Choose the .apk file from the app’s release folder.', 'NOT_APK') : e;
    });
    await assertInstallable(apk);
    const saved = await AppRelease.findOneAndUpdate(
      { _id: id, status: 'UPLOADING' },
      { $set: { status: 'READY', version_name: apk.versionName, build: apk.build, min_sdk: apk.minSdk, cert_sha256: apk.certSha256 } },
      { returnDocument: 'after' },
    ).lean<IAppRelease>();
    if (!saved) throw notFound('Upload');
    return saved;
  } catch (e) {
    if (e instanceof AppError && e.code === 'VALIDATION_FAILED') await removeRelease(id).catch((err) => console.error('[app] could not remove a refused APK', err));
    throw e;
  }
}

async function assertInstallable(apk: ApkInfo) {
  if (apk.packageName !== PACKAGE_NAME) throw refuse(`This is another app (${apk.packageName}), not Mangawy.`, 'OTHER_APP');
  if (apk.debuggable) throw refuse('This is a debug build. Build a release APK with scripts/build_release_apk.', 'DEBUG_BUILD');
  if (!apk.certSha256) throw refuse('This APK is not signed, so phones refuse it. Build it with scripts/build_release_apk.', 'NOT_SIGNED');
  if (apk.abis.length && !['arm64-v8a', 'armeabi-v7a'].every((a) => apk.abis.includes(a))) {
    throw refuse(`This APK only works on some phones (${apk.abis.join(', ')}). Build the normal one, without -SplitPerAbi.`, 'SOME_PHONES');
  }
  const last = await AppRelease.findOne({ status: { $ne: 'UPLOADING' } }).sort({ build: -1 }).lean<IAppRelease>();
  if (!last?.build) return;
  if (apk.build <= last.build) {
    throw refuse(`This APK is version ${apk.versionName} (build ${apk.build}), but build ${last.build} is already here. Phones only install a higher build number: build the APK again with -BumpBuild.`, 'OLD_BUILD');
  }
  if (last.cert_sha256 && last.cert_sha256 !== apk.certSha256) {
    throw refuse('This APK is signed with another key than the last one, so phones would refuse it. Build it on the computer that made the earlier APKs.', 'OTHER_KEY');
  }
}

export async function updateRelease(id: string, input: { forced?: boolean; notes?: string | null; notesAr?: string | null; publish?: true }) {
  const r = await AppRelease.findOne({ _id: id, status: { $ne: 'UPLOADING' } });
  if (!r) throw notFound('Update');
  if (input.forced !== undefined) r.forced = input.forced;
  if (input.notes !== undefined) r.notes = input.notes || null;
  if (input.notesAr !== undefined) r.notes_ar = input.notesAr || null;
  const publishing = !!input.publish && r.status === 'READY';
  if (publishing) {
    r.status = 'PUBLISHED';
    r.published_at = new Date();
  }
  await r.save();
  return { release: r.toObject() as IAppRelease, publishing };
}

/** The files first: if storage refuses, the row stays and the admin can try again. */
export async function removeRelease(id: string) {
  const r = await AppRelease.findById(id).lean<IAppRelease>();
  if (!r) throw notFound('Update');
  await deleteFromStorage(await storageOf(r), folder(id), { visibility: 'RESTRICTED', folder: true }).catch((e) => {
    console.error('[app] could not delete an APK', e);
    throw new AppError('STORAGE_UNAVAILABLE', 'The storage did not delete the file. Try again.');
  });
  await AppRelease.deleteOne({ _id: id });
  return r;
}
