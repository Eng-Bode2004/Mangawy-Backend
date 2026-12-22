// Shop logos, banners and product photos: small pictures the owner uploads,
// always read through this API, so no public bucket address is needed.
import { AppError } from '../../../common/errors';
import { MediaAsset } from '../../Media_Services/Models';
import { MAX_IMAGE_BYTES, deleteStoredImage, readStoredImage, storeImage } from '../../Media_Services/Services/smallImages';
import { Shop, ShopItem } from '../Models';

export { MAX_IMAGE_BYTES };
const UNUSED_AFTER_MS = 24 * 3600 * 1000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

export const shopImageUrl = (id: string, apiBase: string) => `${apiBase}/api/v1/media/public/shop/${id}`;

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

export const readShopImage = async (id: string) => readStoredImage(await MediaAsset.findOne({ _id: id, visibility: 'PUBLIC', storage_key: { $regex: '^shops/' } }).lean());

/** Deletes pictures from storage and the database. A file storage refuses to delete keeps its row, so a later clean-up tries again. */
export async function deleteImages(ids: (string | null)[]) {
  const assets = await MediaAsset.find({ _id: { $in: ids.filter(Boolean) as string[] }, storage_key: { $regex: '^shops/' } }).lean();
  let deleted = 0;
  for (const a of assets) {
    try {
      await deleteStoredImage(a);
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
