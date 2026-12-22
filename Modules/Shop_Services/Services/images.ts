// Shop logos, banners and product photos: small pictures the owner uploads.
// They go to the storage bucket when there is one (else MEDIA_ROOT) and are
// always read through this API, so no public bucket address is needed.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../../../common/errors';
import { MediaAsset } from '../../Media_Services/Models';
import { bucketKey, deleteFromStorage, localPath, readObject, s3Client, storageError, storageForNewMedia, storageProviderById } from '../../Media_Services/Services/storage';
import { Shop, ShopItem } from '../Models';

export const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const UNUSED_AFTER_MS = 24 * 3600 * 1000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** What the bytes really are, whatever the upload called itself. */
function sniff(b: Uint8Array): { mime: string; ext: string } | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b[0] === 0x89 && ascii(1, 4) === 'PNG') return { mime: 'image/png', ext: 'png' };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

export const shopImageUrl = (id: string, apiBase: string) => `${apiBase}/api/v1/media/public/shop/${id}`;

/** Checks an uploaded picture, stores it under `folder` and returns its id. Also used for community pictures. */
export async function storeImage(ownerId: string, folder: string, bytes: Uint8Array, visibility: 'PUBLIC' | 'RESTRICTED') {
  if (!bytes.length) throw new AppError('VALIDATION_FAILED', 'The picture is empty.', { field: 'images' });
  if (bytes.length > MAX_IMAGE_BYTES) throw new AppError('VALIDATION_FAILED', 'The picture is too big (3 MB at most).', { field: 'images' });
  const type = sniff(bytes);
  if (!type) throw new AppError('VALIDATION_FAILED', 'Use a JPG, PNG or WebP picture.', { field: 'images' });

  const id = crypto.randomUUID();
  const key = `${folder}/${id}.${type.ext}`;
  const provider = await storageForNewMedia();
  if (provider.provider_type === 'LOCAL') {
    try {
      await mkdir(path.dirname(localPath(key)), { recursive: true });
      await writeFile(localPath(key), bytes);
    } catch (e) {
      throw storageError(e);
    }
  } else {
    await s3Client().write(bucketKey(key, visibility), bytes, { type: type.mime });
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

export async function uploadShopImage(ownerId: string, bytes: Uint8Array, apiBase: string) {
  const id = await storeImage(ownerId, `shops/${ownerId}`, bytes, 'PUBLIC');
  void deleteUnusedImages(ownerId).catch((e) => console.error('[shops] could not clean up unused pictures', e));
  return { id, url: shopImageUrl(id, apiBase) };
}

/** Picture ids from what a client sends back (an id, or the URL it was given). They must be the owner's own uploads. */
export async function ownImageIds(ownerId: string, refs: string[], field: string): Promise<string[]> {
  const ids = refs.flatMap((r) => new RegExp(`(?:^|/shop/)(${UUID})$`, 'i').exec(r)?.[1]?.toLowerCase() ?? []);
  const unique = [...new Set(ids)];
  const found = await MediaAsset.countDocuments({ _id: { $in: unique }, uploaded_by: ownerId, storage_key: { $regex: '^shops/' } });
  if (ids.length !== refs.length || found !== unique.length) throw new AppError('VALIDATION_FAILED', 'Upload the pictures again.', { field });
  return unique;
}

export async function readShopImage(id: string) {
  const asset = await MediaAsset.findOne({ _id: id, visibility: 'PUBLIC', storage_key: { $regex: '^shops/' } }).lean();
  const provider = asset ? await storageProviderById(asset.storage_provider_id) : null;
  if (!asset || !provider) return null;
  const bytes = await readObject(provider, asset.storage_key, AbortSignal.timeout(15_000), MAX_IMAGE_BYTES, 'PUBLIC').catch(() => null);
  return bytes ? { bytes, mime: asset.mime_type } : null;
}

/** Deletes pictures from storage and the database. A file storage refuses to delete keeps its row, so a later clean-up tries again. */
export async function deleteImages(ids: (string | null)[]) {
  const assets = await MediaAsset.find({ _id: { $in: ids.filter(Boolean) as string[] }, storage_key: { $regex: '^shops/' } }).lean();
  let deleted = 0;
  for (const a of assets) {
    try {
      const provider = await storageProviderById(a.storage_provider_id);
      if (provider) await deleteFromStorage(provider, a.storage_key, { visibility: 'PUBLIC' });
      await MediaAsset.deleteOne({ _id: a._id });
      deleted++;
    } catch (e) {
      console.error('[shops] could not delete picture', a._id, e);
    }
  }
  return deleted;
}

/** Pictures uploaded over a day ago that no shop or product of this owner uses. */
export async function deleteUnusedImages(ownerId: string) {
  const old = await MediaAsset.find({ uploaded_by: ownerId, storage_key: { $regex: `^shops/${ownerId}/` }, created_at: { $lt: new Date(Date.now() - UNUSED_AFTER_MS) } }, { _id: 1 }).lean();
  if (!old.length) return 0;
  const shop = await Shop.findOne({ owner_id: ownerId }).lean();
  const items = shop ? await ShopItem.find({ shop_id: shop._id }, { image_ids: 1 }).lean() : [];
  const used = new Set([shop?.logo_media_id, shop?.banner_media_id, ...items.flatMap((i) => i.image_ids)]);
  return deleteImages(old.map((a) => a._id).filter((id) => !used.has(id)));
}
