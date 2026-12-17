// MANGAWY_STORAGE: the licensor delivered the video files and Mangawy hosts
// them (LOCAL folder, Mangawy's own bucket, or object storage behind a public CDN).
import { access } from 'node:fs/promises';
import path from 'node:path/posix';
import type { IMediaAsset } from '../../../Media_Services/Models';
import { MIME_TYPES, inspectSource } from '../../../Media_Services/Services/manifests';
import { signPlayback } from '../../../Media_Services/Services/playbackTokens';
import { checkObjectStorage, isManagedBucket, mediaRoot, objectStorageConfigured, readObject, remoteUrl, statObject, storageProviderById } from '../../../Media_Services/Services/storage';
import type { IContentProvider, IStreamingAsset } from '../../Models';
import { StreamError, type AdapterContext, type StreamingProviderAdapter } from './types';

async function storageFor(media: IMediaAsset | null) {
  if (!media) throw new StreamError('MISCONFIGURED', 'Streaming asset has no media asset');
  if (media.processing_status !== 'READY') throw new StreamError('INVALID_ASSET', `Media asset is ${media.processing_status}`);
  const storage = await storageProviderById(media.storage_provider_id);
  if (!storage || !storage.is_active) throw new StreamError('UNAVAILABLE', 'Storage provider is inactive');
  return storage;
}

const encodeKey = (key: string) => key.split('/').map(encodeURIComponent).join('/');

export const mangawyStorageAdapter: StreamingProviderAdapter = {
  key: 'MANGAWY_STORAGE',

  capabilities(provider: IContentProvider) {
    return {
      search: false,
      details: false,
      seasons: false,
      episodes: false,
      sources: true,
      resolve: true,
      subtitles: true,
      qualities: true,
      skipTimes: true,
      health: true,
      languages: provider.configuration?.languages ?? [],
      protocols: provider.configuration?.protocols?.length ? provider.configuration.protocols : ['HLS', 'DASH', 'MP4'],
    };
  },

  validateConfig() {
    return [];
  },

  async health() {
    if (objectStorageConfigured()) return checkObjectStorage();
    const started = performance.now();
    try {
      await access(mediaRoot());
      return { ok: true, latencyMs: Math.round(performance.now() - started), message: 'Media storage reachable' };
    } catch (e) {
      return { ok: false, latencyMs: Math.round(performance.now() - started), message: `Media root not readable: ${(e as Error).message}` };
    }
  },

  async probe(ctx: AdapterContext, asset: IStreamingAsset, media: IMediaAsset | null) {
    const storage = await storageFor(media);
    const { exists } = await statObject(storage, media!.storage_key, ctx.signal);
    if (!exists) throw new StreamError('NOT_FOUND', 'The video file is missing from storage');
    const bytes = await readObject(storage, media!.storage_key, ctx.signal, asset.protocol === 'MP4' ? 64 : 2 * 1024 * 1024);
    const info = inspectSource(asset.protocol, bytes);
    return {
      protocol: asset.protocol,
      qualities: info.qualities.length ? info.qualities : asset.qualities,
      audioLanguages: info.audioLanguages.length ? info.audioLanguages : asset.audio_languages.length ? asset.audio_languages : [asset.language_code],
      manifestSubtitleLanguages: info.subtitleLanguages,
    };
  },

  async resolve(_ctx, asset, media, req) {
    const storage = await storageFor(media);
    const key = media!.storage_key;
    if (storage.provider_type === 'LOCAL' || isManagedBucket(storage)) {
      // Served through the API's signed playback links (the bucket stays private).
      // Packages unlock their whole folder (renditions, segments); a single file only itself.
      const scope = asset.protocol === 'HLS' || asset.protocol === 'DASH' ? `${path.dirname(key)}/` : key;
      const token = signPlayback({ sid: req.sessionId, spid: storage._id, p: scope, e: Math.floor(req.expiresAt.getTime() / 1000) });
      return {
        url: `${req.apiBase}/api/v1/playback/${token}/${encodeKey(path.basename(key))}`,
        protocol: asset.protocol,
        mimeType: MIME_TYPES[asset.protocol],
        expiresAt: req.expiresAt,
      };
    }
    if (media!.visibility !== 'PUBLIC') {
      // Restricted files on S3/R2 need presigned URLs, which need storage credentials.
      throw new StreamError('MISCONFIGURED', 'Restricted files on remote storage need signed URLs (configure storage credentials)');
    }
    const url = remoteUrl(storage, key);
    if (!url) throw new StreamError('MISCONFIGURED', 'Storage provider has no public_base_url');
    return { url, protocol: asset.protocol, mimeType: MIME_TYPES[asset.protocol], expiresAt: req.expiresAt };
  },
};
