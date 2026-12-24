// Covers and chapter pages. The dashboard sends finished pictures; they are
// kept like the other small pictures (storage bucket, else MEDIA_ROOT).
import { MediaAsset } from '../../Media_Services/Models';
import { MAX_IMAGE_BYTES, deleteStoredImage, readStoredImage, storeImage } from '../../Media_Services/Services/smallImages';
import { Manga } from '../Models';

export { MAX_IMAGE_BYTES };
const COVERS = 'manga/covers';
const UNUSED_AFTER_MS = 24 * 3600_000;

export const pictureUrl = (id: string | null, apiBase: string) => (id ? `${apiBase}/api/v1/media/public/manga/${id}` : null);

export async function uploadCover(adminId: string, bytes: Uint8Array) {
  const id = await storeImage(adminId, COVERS, bytes, 'PUBLIC');
  void deleteUnusedCovers().catch((e) => console.error('[manga] could not clean up covers', e));
  return id;
}
/** Covers sent over a day ago for a manga that was never saved. */
async function deleteUnusedCovers() {
  const old = await MediaAsset.find({ storage_key: { $regex: `^${COVERS}/` }, created_at: { $lt: new Date(Date.now() - UNUSED_AFTER_MS) } }, { _id: 1 }).lean();
  const used = new Set((await Manga.find({}, { cover_media_id: 1 }).lean()).map((m) => m.cover_media_id));
  await deletePictures(old.map((a) => a._id).filter((id) => !used.has(id)));
}
export const isCover = async (id: string) => !!(await MediaAsset.exists({ _id: id, storage_key: { $regex: `^${COVERS}/` } }));

export const storePage = (adminId: string, chapterId: string, bytes: Uint8Array) => storeImage(adminId, `manga/pages/${chapterId}`, bytes, 'PUBLIC');

export async function readPicture(id: string) {
  return readStoredImage(await MediaAsset.findOne({ _id: id, storage_key: { $regex: '^manga/' } }).lean());
}

/** Deletes files and rows. One that storage will not delete is logged and kept. */
export async function deletePictures(ids: string[]) {
  const assets = await MediaAsset.find({ _id: { $in: ids }, storage_key: { $regex: '^manga/' } }).lean();
  for (let i = 0; i < assets.length; i += 8) {
    await Promise.all(assets.slice(i, i + 8).map((a) => deleteStoredImage(a).catch((e) => console.error('[manga] could not delete picture', a._id, e))));
  }
}
