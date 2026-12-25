// Creators' pictures: avatar, banner, title covers and episode thumbnails.
// Always read through this API, so no public bucket address is needed.
import { AppError } from '../../../common/errors';
import { Anime, AnimeEpisode } from '../../Anime_Services/Models';
import { MediaAsset } from '../../Media_Services/Models';
import { creatorPictureUrl } from '../../Media_Services/Services/storage';
import { MAX_IMAGE_BYTES, deleteStoredImage, readStoredImage, storeImage } from '../../Media_Services/Services/smallImages';
import { Creator } from '../Models';

export { MAX_IMAGE_BYTES };
const UNUSED_AFTER_MS = 24 * 3600_000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

export const pictureUrl = (id: string | null, apiBase: string) => (id ? creatorPictureUrl(id, apiBase) : null);

export async function uploadPicture(userId: string, bytes: Uint8Array, apiBase: string) {
  const id = await storeImage(userId, `creators/${userId}`, bytes, 'PUBLIC');
  void deleteUnused(userId).catch((e) => console.error('[creators] could not clean up pictures', e));
  return { id, url: pictureUrl(id, apiBase)! };
}

/** The picture id behind what a client sends back (an id, or the address it was given). It must be their own upload. */
export async function ownPicture(userId: string, given: string | null | undefined, field: string): Promise<string | null> {
  if (!given) return null;
  const id = new RegExp(`(?:^|/creator/)(${UUID})$`, 'i').exec(given)?.[1]?.toLowerCase();
  if (!id || !(await MediaAsset.exists({ _id: id, storage_key: { $regex: `^creators/${userId}/` } }))) throw new AppError('VALIDATION_FAILED', 'Upload the picture again.', { field });
  return id;
}

export const readPicture = async (id: string) => readStoredImage(await MediaAsset.findOne({ _id: id, visibility: 'PUBLIC', storage_key: { $regex: '^creators/' } }).lean());

export async function deletePictures(ids: (string | null | undefined)[]) {
  for (const a of await MediaAsset.find({ _id: { $in: ids.filter(Boolean) as string[] }, storage_key: { $regex: '^creators/' } }).lean()) {
    await deleteStoredImage(a).catch((e) => console.error('[creators] could not delete picture', a._id, e));
  }
}

/** Uploaded over a day ago and used nowhere. */
async function deleteUnused(userId: string) {
  const old = (await MediaAsset.find({ storage_key: { $regex: `^creators/${userId}/` }, created_at: { $lt: new Date(Date.now() - UNUSED_AFTER_MS) } }, { _id: 1 }).lean()).map((a) => a._id);
  if (!old.length) return;
  const [creator, titles, episodes] = await Promise.all([
    Creator.findOne({ owner_id: userId }, { avatar_media_id: 1, banner_media_id: 1 }).lean(),
    Anime.find({ $or: [{ cover_media_id: { $in: old } }, { banner_media_id: { $in: old } }] }, { cover_media_id: 1, banner_media_id: 1 }).lean(),
    AnimeEpisode.find({ thumbnail_media_id: { $in: old } }, { thumbnail_media_id: 1 }).lean(),
  ]);
  const used = new Set([creator?.avatar_media_id, creator?.banner_media_id, ...titles.flatMap((t) => [t.cover_media_id, t.banner_media_id]), ...episodes.map((e) => e.thumbnail_media_id)]);
  await deletePictures(old.filter((id) => !used.has(id)));
}

export async function deleteAllPictures(userId: string) {
  await deletePictures((await MediaAsset.find({ storage_key: { $regex: `^creators/${userId}/` } }, { _id: 1 }).lean()).map((a) => a._id));
}
