// Small pictures people upload (shop photos, group photos, pictures in a chat).
// They go to the storage bucket when there is one, else to MEDIA_ROOT, and are
// read back once before the upload counts as done. If storage refuses or cannot
// be read, the picture is kept in the database instead, so an upload never
// fails, or shows up broken, because of storage.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../../../common/errors';
import { ImageBlob, MediaAsset, StorageProvider, type IMediaAsset, type IStorageProvider } from '../Models';
import { bucketKey, deleteFromStorage, localPath, readObject, s3Client, storageForNewMedia, storageProviderById } from './storage';

export const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
export const DATABASE_PROVIDER_NAME = 'Mangawy database (small pictures)';
const STORAGE_WAIT_MS = 10_000;

type ImageVisibility = 'PUBLIC' | 'RESTRICTED';
type Stored = Pick<IMediaAsset, '_id' | 'storage_provider_id' | 'storage_key' | 'mime_type' | 'visibility'>;

/** What the bytes really are, whatever the upload called itself. */
function sniff(b: Uint8Array): { mime: string; ext: string } | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b[0] === 0x89 && ascii(1, 4) === 'PNG') return { mime: 'image/png', ext: 'png' };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (ascii(0, 4) === 'GIF8') return { mime: 'image/gif', ext: 'gif' };
  return null;
}

const inTime = <T>(work: Promise<T>) => {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, no) => void (timer = setTimeout(() => no(new Error(`storage did not answer in ${STORAGE_WAIT_MS / 1000} seconds`)), STORAGE_WAIT_MS)));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};
const read = (p: IStorageProvider, key: string, visibility: ImageVisibility) => inTime(readObject(p, key, AbortSignal.timeout(STORAGE_WAIT_MS), MAX_IMAGE_BYTES, visibility));

async function databaseProvider() {
  return StorageProvider.findOneAndUpdate(
    { name: DATABASE_PROVIDER_NAME },
    { $setOnInsert: { name: DATABASE_PROVIDER_NAME, provider_type: 'OTHER', configuration: {}, is_active: true } },
    { upsert: true, returnDocument: 'after' },
  ).orFail();
}

/** Writes the picture and reads it back; throws when either does not work. */
async function toStorage(key: string, bytes: Uint8Array, mime: string, visibility: ImageVisibility) {
  const provider = await storageForNewMedia();
  if (provider.provider_type === 'LOCAL') {
    await mkdir(path.dirname(localPath(key)), { recursive: true });
    await writeFile(localPath(key), bytes);
  } else {
    await inTime(s3Client().write(bucketKey(key, visibility), bytes, { type: mime }));
  }
  const back = await read(provider, key, visibility);
  if (back.length !== bytes.length) throw new Error(`storage gave back ${back.length} of ${bytes.length} bytes`);
  return provider;
}

/** Checks an uploaded picture, stores it under `folder` and returns its id. */
export async function storeImage(ownerId: string, folder: string, bytes: Uint8Array, visibility: ImageVisibility) {
  const refuse = (reason: string, message: string) => new AppError('VALIDATION_FAILED', message, { field: 'images', details: { reason } });
  if (!bytes.length) throw refuse('PICTURE_EMPTY', 'The picture is empty.');
  if (bytes.length > MAX_IMAGE_BYTES) throw refuse('PICTURE_TOO_BIG', 'The picture is too big (3 MB at most).');
  const type = sniff(bytes);
  if (!type) throw refuse('PICTURE_TYPE', 'Use a JPG, PNG, WebP or GIF picture.');

  const id = crypto.randomUUID();
  const key = `${folder}/${id}.${type.ext}`;
  let provider: IStorageProvider;
  try {
    provider = await toStorage(key, bytes, type.mime, visibility);
  } catch (e) {
    console.error(`[pictures] storage failed for ${key}, keeping it in the database instead:`, (e as Error)?.message ?? e);
    provider = await databaseProvider();
    await ImageBlob.create({ _id: id, bytes: Buffer.from(bytes) });
  }
  await MediaAsset.create({
    _id: id,
    storage_provider_id: provider._id,
    storage_key: key,
    file_name: `${id}.${type.ext}`,
    mime_type: type.mime,
    file_extension: type.ext,
    file_size_bytes: bytes.length,
    media_type: 'IMAGE',
    processing_status: 'READY',
    visibility,
    uploaded_by: ownerId,
  });
  return id;
}

/** The picture's bytes. null when it does not exist; throws when it exists but cannot be read right now. */
export async function readStoredImage(asset: Stored | null) {
  const provider = asset && (await storageProviderById(asset.storage_provider_id));
  if (!asset || !provider) return null;
  if (provider.name === DATABASE_PROVIDER_NAME) {
    const blob = await ImageBlob.findById(asset._id);
    return blob && { bytes: new Uint8Array(blob.bytes), mime: asset.mime_type };
  }
  const get = () => read(provider, asset.storage_key, asset.visibility as ImageVisibility);
  try {
    // A storage hiccup should not show as a broken picture.
    return { bytes: await get().catch(get), mime: asset.mime_type };
  } catch (e) {
    console.error(`[pictures] could not read ${asset.storage_key}:`, (e as Error)?.message ?? e);
    throw new AppError('STORAGE_UNAVAILABLE', 'The picture cannot be loaded right now.');
  }
}

/** Removes the file and its row. Throws when storage refuses, so the row stays for a later clean-up. */
export async function deleteStoredImage(asset: Stored) {
  const provider = await storageProviderById(asset.storage_provider_id);
  if (provider?.name === DATABASE_PROVIDER_NAME) await ImageBlob.deleteOne({ _id: asset._id });
  else if (provider) await deleteFromStorage(provider, asset.storage_key, { visibility: asset.visibility as ImageVisibility });
  await MediaAsset.deleteOne({ _id: asset._id });
}
