// "Add link": an admin attaches a direct video link (HLS .m3u8, DASH .mpd or
// MP4) to an episode or movie. Links stay inside the licensed model: each host
// is a LICENSED_ORIGIN source with an allow-list, and nothing plays until an
// admin confirms Mangawy holds the rights for that source (recorded as its
// distribution agreement). "Add link" takes only files Mangawy's own player can
// play; a partner's player page goes through "Official embed" (addEpisodeEmbed).
import { AppError, notFound } from '../../../common/errors';
import { assertSafeUrl } from '../../../common/safeFetch';
import { env } from '../../../config/env';
import { Anime, AnimeEpisode } from '../../Anime_Services/Models';
import { ContentAccessRule, ContentLicense, ContentProvider, StreamingAsset, type IContentProvider } from '../Models';
import { createExternalAsset, createProvider, recordAgreement, setProviderActive } from './admin';
import { clearStreamingCaches, invalidateCatalogCache, verifyAsset } from './engine';

export type LinkProtocol = 'HLS' | 'DASH' | 'MP4';

/** The protocol of a direct video link, from its file extension. */
export function linkProtocol(url: URL): LinkProtocol | null {
  const p = url.pathname.toLowerCase();
  if (p.endsWith('.m3u8')) return 'HLS';
  if (p.endsWith('.mpd')) return 'DASH';
  if (/\.(mp4|m4v)$/.test(p)) return 'MP4';
  return null;
}

const linkSourceName = (host: string) => `Link source: ${host}`.slice(0, 150);
const embedSourceName = (host: string) => `Official embed: ${host}`.slice(0, 150);

/**
 * The source for a host, created (switched off) the first time: LICENSED_ORIGIN
 * for video links, PARTNER_EMBED for a partner's embedded player.
 */
async function sourceFor(url: URL, adapter: 'LICENSED_ORIGIN' | 'PARTNER_EMBED' = 'LICENSED_ORIGIN'): Promise<IContentProvider> {
  const host = url.hostname.toLowerCase();
  const existing = await ContentProvider.findOne({ adapter, 'configuration.allowed_hosts': host, 'configuration.origin_base_url': { $regex: `^https?://${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(:\\d+)?/?$`, $options: 'i' } }).lean();
  if (existing) return existing;
  const embed = adapter === 'PARTNER_EMBED';
  const created = await createProvider({
    name: embed ? embedSourceName(host) : linkSourceName(host),
    provider_type: 'STREAMING',
    adapter,
    website_url: `${url.protocol}//${url.host}`,
    priority: embed ? 30 : 50,
    // Health checks fetch the first linked video or player (site roots often answer 404).
    configuration: { origin_base_url: `${url.protocol}//${url.host}/`, allowed_hosts: [host], protocols: embed ? ['EMBED'] : ['HLS', 'DASH', 'MP4'], health_url: url.toString() },
  } as Parameters<typeof createProvider>[0]);
  return (await ContentProvider.findById((created as { _id?: string; id?: string })._id ?? (created as { id: string }).id).lean())!;
}

/** A current agreement for streaming already on file? */
const hasRights = (p: IContentProvider) => {
  const a = p.agreement;
  return !!a && a.commercial_use && a.distribution_types.includes('STREAMING') && a.expires_at > new Date();
};

/** License and access rule for the title from this source, published episode and title. */
async function makePlayable(providerId: string, episodeId: string, expiresAt: Date) {
  const episode = await AnimeEpisode.findById(episodeId).lean();
  if (!episode) return;
  const now = new Date();
  const licensed = await ContentLicense.exists({
    provider_id: providerId,
    distribution_type: 'STREAMING',
    status: 'ACTIVE',
    ends_at: { $gt: now },
    $or: [
      { content_type: 'ANIME', content_id: episode.anime_id },
      { content_type: 'EPISODE', content_id: episode._id },
    ],
  });
  if (!licensed) {
    await ContentLicense.create({
      provider_id: providerId,
      content_type: 'ANIME',
      content_id: episode.anime_id,
      territory_codes: ['WW'],
      distribution_type: 'STREAMING',
      starts_at: new Date(now.getTime() - 60_000),
      ends_at: expiresAt,
      license_reference: 'LINK:admin-confirmed',
      status: 'ACTIVE',
    });
  }
  const hasRule = await ContentAccessRule.exists({ is_active: true, $or: [{ content_type: 'ANIME', content_id: episode.anime_id }, { content_type: 'EPISODE', content_id: episode._id }] });
  if (!hasRule) await ContentAccessRule.create({ content_type: 'ANIME', content_id: episode.anime_id, access_type: env.uploads.defaultAccess, is_active: true });
  await AnimeEpisode.updateOne({ _id: episode._id }, { is_published: true });
  await Anime.updateOne({ _id: episode.anime_id, is_published: false }, { is_published: true });
  clearStreamingCaches();
  invalidateCatalogCache();
}

/** The source with a current streaming agreement (recorded from the admin's confirmation), switched on. */
async function withRights(source: IContentProvider, url: URL, input: AddLinkInput, adminId: string, kind: 'link' | 'embed') {
  if (!hasRights(source)) {
    if (!input.confirmRights) {
      const ask =
        kind === 'embed'
          ? `Confirm that ${url.hostname} allows Mangawy to show its player for this title first.`
          : `Confirm that Mangawy has the rights to stream videos from ${url.hostname} first.`;
      throw new AppError('FORBIDDEN', ask, { field: 'confirmRights', details: { reason: 'RIGHTS_NOT_CONFIRMED', host: url.hostname } });
    }
    const now = new Date();
    await recordAgreement(
      source._id,
      {
        reference: (input.rightsReference?.trim() || (kind === 'embed' ? `Embedding permission confirmed by an admin for ${url.hostname}` : `Confirmed by an admin for links from ${url.hostname}`)).slice(0, 255),
        territories: ['WW'],
        distribution_types: ['STREAMING'],
        commercial_use: true,
        starts_at: new Date(now.getTime() - 60_000),
        expires_at: new Date(now.getTime() + 10 * 365 * 86400_000),
        notes: kind === 'embed' ? 'Recorded from "Official embed" on the admin Anime page.' : 'Recorded from "Add link" on the admin Anime page.',
      },
      adminId,
    );
    source = (await ContentProvider.findById(source._id).lean())!;
  }
  if (!source.is_active) await setProviderActive(source._id, true);
  return source;
}

export interface AddLinkInput {
  url: string;
  languageCode: string;
  /** The admin confirms Mangawy holds streaming rights for this source. */
  confirmRights: boolean;
  /** Contract / licence reference for the rights, if there is one. */
  rightsReference?: string;
}

export async function addEpisodeLink(episodeId: string, input: AddLinkInput, adminId: string) {
  const episode = await AnimeEpisode.findById(episodeId).lean();
  if (!episode) throw notFound('Episode');
  let url: URL;
  try {
    url = new URL(input.url.trim());
  } catch {
    throw new AppError('VALIDATION_FAILED', 'That is not a valid link.', { field: 'url' });
  }
  const protocol = linkProtocol(url);
  if (!protocol) {
    throw new AppError('VALIDATION_FAILED', 'Paste a direct video link ending in .m3u8 (HLS), .mpd (DASH) or .mp4. Web pages and embedded players cannot be played by Mangawy.', { field: 'url' });
  }
  try {
    await assertSafeUrl(url.toString(), [url.hostname]);
  } catch (e) {
    throw new AppError('VALIDATION_FAILED', `This link cannot be used: ${(e as Error).message}.`, { field: 'url' });
  }

  const source = await withRights(await sourceFor(url), url, input, adminId, 'link');

  const reference = `${url.pathname.replace(/^\/+/, '')}${url.search}`;
  const existing = await StreamingAsset.findOne({ provider_id: source._id, external_asset_reference: reference }).lean();
  if (existing && existing.episode_id !== episodeId) {
    const other = await AnimeEpisode.findById(existing.episode_id, { anime_id: 1, episode_number: 1 }).lean();
    const title = other ? (await Anime.findById(other.anime_id, { title: 1 }).lean())?.title : null;
    throw new AppError('CONFLICT', `This link is already used for ${title ? `"${title}" episode ${other!.episode_number}` : 'another episode'}. One video file can belong to one episode only.`, { field: 'url' });
  }
  const asset = existing ?? (await createExternalAsset({ episode_id: episodeId, provider_id: source._id, external_asset_reference: reference, protocol, language_code: input.languageCode, priority: 50 }));
  if (existing && !existing.is_active) await StreamingAsset.updateOne({ _id: existing._id }, { is_active: true, availability: 'UNKNOWN', consecutive_failures: 0 });

  const check = await verifyAsset(asset._id);
  if (check.ok) await makePlayable(source._id, episodeId, source.agreement?.expires_at ?? new Date(Date.now() + 10 * 365 * 86400_000));
  return {
    assetId: asset._id,
    protocol,
    source: { id: source._id, name: source.name, host: url.hostname },
    playable: check.ok,
    problem: check.ok ? null : check.message,
  };
}

/**
 * "Official embed": the partner's own player page for an episode, shown inside
 * Mangawy (the website frames it, the app opens it in a web view). Accepted only
 * when the partner's page allows other sites to show it.
 */
export async function addEpisodeEmbed(episodeId: string, input: AddLinkInput, adminId: string) {
  const episode = await AnimeEpisode.findById(episodeId).lean();
  if (!episode) throw notFound('Episode');
  let url: URL;
  try {
    url = new URL(input.url.trim());
  } catch {
    throw new AppError('VALIDATION_FAILED', 'That is not a valid link.', { field: 'url' });
  }
  if (url.protocol !== 'https:' && !(env.streaming.allowPrivateOrigins && url.protocol === 'http:')) {
    throw new AppError('VALIDATION_FAILED', 'Embed links must use https://.', { field: 'url' });
  }
  if (linkProtocol(url)) {
    throw new AppError('VALIDATION_FAILED', 'This is a video file, not a player page. Use "Add link" for video files.', { field: 'url' });
  }
  url.hash = '';
  try {
    await assertSafeUrl(url.toString(), [url.hostname]);
  } catch (e) {
    throw new AppError('VALIDATION_FAILED', `This link cannot be used: ${(e as Error).message}.`, { field: 'url' });
  }

  const source = await withRights(await sourceFor(url, 'PARTNER_EMBED'), url, input, adminId, 'embed');
  const reference = `${url.pathname.replace(/^\/+/, '')}${url.search}`;
  const existing = await StreamingAsset.findOne({ provider_id: source._id, external_asset_reference: reference }).lean();
  if (existing && existing.episode_id !== episodeId) {
    const other = await AnimeEpisode.findById(existing.episode_id, { anime_id: 1, episode_number: 1 }).lean();
    const title = other ? (await Anime.findById(other.anime_id, { title: 1 }).lean())?.title : null;
    throw new AppError('CONFLICT', `This player is already used for ${title ? `"${title}" episode ${other!.episode_number}` : 'another episode'}.`, { field: 'url' });
  }
  const asset = existing ?? (await createExternalAsset({ episode_id: episodeId, provider_id: source._id, external_asset_reference: reference, protocol: 'EMBED', language_code: input.languageCode, priority: 30 }));
  if (existing && !existing.is_active) await StreamingAsset.updateOne({ _id: existing._id }, { is_active: true, availability: 'UNKNOWN', consecutive_failures: 0 });

  const check = await verifyAsset(asset._id);
  if (!check.ok) {
    // A page that cannot be shown is not kept as a source.
    await StreamingAsset.updateOne({ _id: asset._id }, { is_active: false });
    clearStreamingCaches();
    throw new AppError('VALIDATION_FAILED', `This page cannot be shown inside Mangawy: ${check.message}`, { field: 'url', details: { reason: check.kind } });
  }
  await makePlayable(source._id, episodeId, source.agreement?.expires_at ?? new Date(Date.now() + 10 * 365 * 86400_000));
  return { assetId: asset._id, protocol: 'EMBED' as const, source: { id: source._id, name: source.name, host: url.hostname }, playable: true, problem: null };
}

/** Removes a link (deactivates the asset; the source and its agreement stay). */
export async function removeEpisodeLink(assetId: string) {
  const a = await StreamingAsset.findById(assetId);
  if (!a) throw notFound('Link');
  a.is_active = false;
  await a.save();
  clearStreamingCaches();
  invalidateCatalogCache();
  return { id: a._id, removed: true };
}
