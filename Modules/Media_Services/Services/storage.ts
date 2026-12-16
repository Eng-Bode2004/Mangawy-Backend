// Where media bytes live. LOCAL = a folder on the API server (MEDIA_ROOT);
// S3/R2/OTHER = object storage reached through a public CDN base URL.
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../../../config/env';
import { safeFetch } from '../../../common/safeFetch';
import { StorageProvider, type IStorageProvider } from '../Models';

export const LOCAL_PROVIDER_NAME = 'Mangawy local storage';

export const mediaRoot = () => path.resolve(env.streaming.mediaRoot);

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
export async function statObject(p: IStorageProvider, key: string, signal: AbortSignal): Promise<{ exists: boolean; size: number | null }> {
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
export async function readObject(p: IStorageProvider, key: string, signal: AbortSignal, maxBytes = 2 * 1024 * 1024): Promise<Uint8Array> {
  if (p.provider_type === 'LOCAL') {
    const buf = await readFile(localPath(key));
    return buf.subarray(0, maxBytes);
  }
  const url = remoteUrl(p, key);
  if (!url) throw new Error('Storage provider has no public_base_url');
  return (await safeFetch(url, { allowedHosts: storageHosts(p), signal, maxBytes })).body;
}

/** URL for a PUBLIC image (covers, thumbnails), or null. */
export async function publicMediaUrl(mediaId: string | null | undefined, apiBase: string): Promise<string | null> {
  if (!mediaId) return null;
  const { MediaAsset } = await import('../Models');
  const asset = await MediaAsset.findById(mediaId, { storage_provider_id: 1, storage_key: 1, visibility: 1 }).lean();
  if (!asset || asset.visibility !== 'PUBLIC') return null;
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
