// Pictures in the community. Group photos are public (they show in Discover and
// invites). Pictures inside a chat are private files: only its members get them.
import { AppError } from '../../../common/errors';
import { MediaAsset } from '../../Media_Services/Models';
import { MAX_IMAGE_BYTES, deleteStoredImage, readStoredImage, storeImage } from '../../Media_Services/Services/smallImages';
import { ChatGroup, ChatMessage } from '../Models';

export { MAX_IMAGE_BYTES };
const PHOTOS = 'chat/photos';
const folderOf = (groupId: string) => `chat/groups/${groupId}`;
const UNUSED_AFTER_MS = 24 * 3600_000;

export const photoUrl = (id: string | null, apiBase: string) => (id ? `${apiBase}/api/v1/media/public/chat/${id}` : null);

const clean = (run: Promise<unknown>) => void run.catch((e) => console.error('[community] could not clean up pictures', e));

export async function uploadPhoto(userId: string, bytes: Uint8Array) {
  const id = await storeImage(userId, PHOTOS, bytes, 'PUBLIC');
  clean(deleteUnused(PHOTOS, userId, async (ids) => (await ChatGroup.find({ photo_media_id: { $in: ids } }, { photo_media_id: 1 }).lean()).map((g) => g.photo_media_id)));
  return id;
}

export async function uploadChatImage(userId: string, groupId: string, bytes: Uint8Array) {
  const id = await storeImage(userId, folderOf(groupId), bytes, 'RESTRICTED');
  clean(deleteUnused(folderOf(groupId), userId, async (ids) => (await ChatMessage.find({ group_id: groupId, image_id: { $in: ids } }, { image_id: 1 }).lean()).map((m) => m.image_id)));
  return id;
}

/** Uploaded over a day ago and never used. */
async function deleteUnused(folder: string, userId: string, usedAmong: (ids: string[]) => Promise<(string | null)[]>) {
  const old = await MediaAsset.find({ uploaded_by: userId, storage_key: { $regex: `^${folder}/` }, created_at: { $lt: new Date(Date.now() - UNUSED_AFTER_MS) } }, { _id: 1 }).lean();
  if (!old.length) return;
  const used = new Set(await usedAmong(old.map((a) => a._id)));
  await deleteImages(old.map((a) => a._id).filter((id) => !used.has(id)));
}

/** The picture must be this person's own upload, for this place. */
export async function assertOwnImage(userId: string, imageId: string, groupId: string | null) {
  const folder = groupId ? folderOf(groupId) : PHOTOS;
  const ok = await MediaAsset.exists({ _id: imageId, uploaded_by: userId, storage_key: { $regex: `^${folder}/` } });
  if (!ok) throw new AppError('VALIDATION_FAILED', 'Upload the picture again.', { field: 'image' });
}

export async function readImage(imageId: string, groupId: string | null) {
  const folder = groupId ? folderOf(groupId) : PHOTOS;
  return readStoredImage(await MediaAsset.findOne({ _id: imageId, storage_key: { $regex: `^${folder}/` } }).lean());
}

export async function deleteImages(ids: (string | null)[]) {
  const assets = await MediaAsset.find({ _id: { $in: ids.filter(Boolean) as string[] }, storage_key: { $regex: '^chat/' } }).lean();
  for (const a of assets) {
    try {
      await deleteStoredImage(a);
    } catch (e) {
      console.error('[community] could not delete picture', a._id, e);
    }
  }
}

export async function deleteGroupImages(groupId: string) {
  const all = await MediaAsset.find({ storage_key: { $regex: `^${folderOf(groupId)}/` } }, { _id: 1 }).lean();
  await deleteImages(all.map((a) => a._id));
}
