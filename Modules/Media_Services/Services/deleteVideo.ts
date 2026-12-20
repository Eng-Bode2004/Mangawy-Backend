// Deletes an episode's uploaded video for good: the files in storage (bucket or
// server folder), then every record that pointed at them. Pasted links and
// embeds are not files Mangawy holds, so they stay.
import path from 'node:path';
import { AppError, notFound } from '../../../common/errors';
import { logger } from '../../../infrastructure/observability';
import { AnimeEpisode } from '../../Anime_Services/Models';
import { StreamingAsset, StreamingSession, Subtitle } from '../../Content_Access_Services/Models';
import { MediaAsset, MediaProcessingJob, VideoUpload, type IMediaAsset } from '../Models';
import { deleteFromStorage, storageProviderById } from './storage';
import { removeTempFiles } from './uploads/service';

const log = logger('delete-video');

/** Removes the stored file; for an HLS/DASH package, the folder with all its qualities and segments. */
async function deleteFiles(media: IMediaAsset, episodePrefix: string) {
  const storage = await storageProviderById(media.storage_provider_id);
  if (!storage) throw new Error('its storage is no longer registered');
  const folder = path.posix.dirname(media.storage_key);
  // Only a folder made for this episode's package is removed whole; anything else is one file.
  const isPackage = /\.(m3u8|mpd)$/.test(media.storage_key) && folder.startsWith(episodePrefix) && /\/(hls|dash)$/.test(folder);
  await deleteFromStorage(storage, isPackage ? folder : media.storage_key, { visibility: media.visibility, folder: isPackage });
}

export async function deleteEpisodeVideo(episodeId: string) {
  const episode = await AnimeEpisode.findById(episodeId).lean();
  if (!episode) throw notFound('Episode');
  const ofEpisode = { 'match.episode_id': episodeId };
  if (await VideoUpload.exists({ ...ofEpisode, status: { $in: ['UPLOADED', 'INSPECTING', 'QUEUED', 'PROCESSING'] } })) {
    throw new AppError('CONFLICT', 'A video for this episode is still being processed. Wait until it is ready or failed, then delete it.');
  }
  const assets = await StreamingAsset.find({ episode_id: episodeId, media_asset_id: { $ne: null } }).lean();
  const ready = await VideoUpload.find({ ...ofEpisode, status: 'READY' }).sort({ completed_at: -1 }).lean();
  if (!assets.length && !ready.length) throw new AppError('NOT_FOUND', 'This episode has no uploaded video.');

  const prefix = `anime/${episode.anime_id}/${episode._id}/`;
  const thumbnail = await MediaAsset.findOne({ storage_key: `${prefix}thumbnail.jpg` }).lean();
  // Only subtitles that arrived with these uploads.
  const subtitles = await Subtitle.find({ episode_id: episodeId, is_official: true, language_code: { $in: ready.flatMap((u) => u.subtitle_languages) } }).lean();
  const media = await MediaAsset.find({ _id: { $in: [...assets.map((a) => a.media_asset_id), ...subtitles.map((s) => s.media_asset_id)] } }).lean();
  if (thumbnail) media.push(thumbnail);

  // Nobody can start or continue watching while the files go away.
  const assetIds = assets.map((a) => a._id);
  await StreamingAsset.updateMany({ _id: { $in: assetIds } }, { is_active: false });
  await StreamingSession.updateMany({ streaming_asset_id: { $in: assetIds }, status: 'ACTIVE' }, { status: 'REVOKED', ended_at: new Date(), end_reason: 'VIDEO_DELETED' });
  await refreshCaches();

  // Files before records: if storage refuses, the records stay and deleting again picks up the rest.
  let freedBytes = 0;
  for (const m of media) {
    try {
      await deleteFiles(m, prefix);
    } catch (e) {
      log.warn('Stored file not deleted', { episodeId, key: m.storage_key, error: (e as Error).message });
      throw new AppError('STORAGE_UNAVAILABLE', `The video was switched off, but storage did not delete all of its files: ${(e as Error).message.split('\n')[0]!.slice(0, 300)}. Press delete again to retry.`);
    }
    freedBytes += m.file_size_bytes;
  }

  const mediaIds = media.map((m) => m._id);
  await Subtitle.deleteMany({ _id: { $in: subtitles.map((s) => s._id) } });
  await StreamingAsset.deleteMany({ _id: { $in: assetIds } });
  await MediaProcessingJob.deleteMany({ media_asset_id: { $in: mediaIds } });
  if (thumbnail) await AnimeEpisode.updateOne({ _id: episodeId, thumbnail_media_id: thumbnail._id }, { thumbnail_media_id: null });
  await MediaAsset.deleteMany({ _id: { $in: mediaIds } });

  // The upload records too (the same file can then be uploaded again), with
  // older attempts that never finished. Attempts newer than the video are kept.
  const last = ready[0]?.completed_at;
  const older = last ? await VideoUpload.find({ ...ofEpisode, status: { $in: ['FAILED', 'UPLOADING', 'DUPLICATE'] }, last_activity_at: { $lt: last } }).lean() : [];
  for (const u of [...ready, ...older]) await removeTempFiles(u);
  await VideoUpload.deleteMany({ _id: { $in: [...ready, ...older].map((u) => u._id) } });
  await refreshCaches();

  const otherSources = await StreamingAsset.countDocuments({ episode_id: episodeId, is_active: true });
  log.info('Episode video deleted', { episodeId, files: media.length, freedBytes });
  return { episodeId, deletedVideos: assets.length, deletedSubtitles: subtitles.length, freedBytes, otherSources };
}

async function refreshCaches() {
  const { clearStreamingCaches, invalidateCatalogCache } = await import('../../Content_Access_Services/Services/engine');
  const { clearVideoAvailability } = await import('../../Anime_Services/Services/catalog');
  clearStreamingCaches();
  invalidateCatalogCache();
  clearVideoAvailability();
}
