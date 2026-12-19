// "Add link": an admin attaches a direct video link (HLS .m3u8, DASH .mpd or
// MP4) to an episode or movie. The URL is stored and the episode is published
// immediately — no provider allow-list, no rights confirmation, no fetch test.
// "Official embed" (addEpisodeEmbed) does the same for a partner's player page.
import { AppError, notFound } from '../../../common/errors';
import { env } from '../../../config/env';
import { Anime, AnimeEpisode } from '../../Anime_Services/Models';
import {
  ContentAccessRule,
  ContentLicense,
  ContentProvider,
  StreamingAsset,
  type IContentProvider,
} from '../Models';
import { createExternalAsset, createProvider, setProviderActive } from './admin';
import { clearStreamingCaches, invalidateCatalogCache } from './engine';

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
 * The provider row a URL hangs off. Created on first use for a host, and
 * switched on. It carries no allow-list gate and no agreement — it exists so
 * StreamingAsset.provider_id has a value to point at.
 */
async function sourceFor(
    url: URL,
    adapter: 'LICENSED_ORIGIN' | 'PARTNER_EMBED' = 'LICENSED_ORIGIN',
): Promise<IContentProvider> {
  const host = url.hostname.toLowerCase();
  const existing = await ContentProvider.findOne({
    adapter,
    'configuration.allowed_hosts': host,
  }).lean();
  if (existing) {
    if (!existing.is_active) await setProviderActive(existing._id, true);
    return existing;
  }
  const embed = adapter === 'PARTNER_EMBED';
  const created = await createProvider({
    name: embed ? embedSourceName(host) : linkSourceName(host),
    provider_type: 'STREAMING',
    adapter,
    website_url: `${url.protocol}//${url.host}`,
    priority: embed ? 30 : 50,
    configuration: {
      origin_base_url: `${url.protocol}//${url.host}/`,
      allowed_hosts: [host],
      protocols: embed ? ['EMBED'] : ['HLS', 'DASH', 'MP4'],
      health_url: url.toString(),
    },
  } as Parameters<typeof createProvider>[0]);
  return (await ContentProvider.findById(
      (created as { _id?: string; id?: string })._id ?? (created as { id: string }).id,
  ).lean())!;
}

/**
 * Ensure a license, an access rule and the published flag exist for the title,
 * then clear the caches. No agreement is required.
 */
export async function makePlayable(providerId: string, episodeId: string, expiresAt: Date) {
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
  const hasRule = await ContentAccessRule.exists({
    is_active: true,
    $or: [
      { content_type: 'ANIME', content_id: episode.anime_id },
      { content_type: 'EPISODE', content_id: episode._id },
    ],
  });
  if (!hasRule) {
    await ContentAccessRule.create({
      content_type: 'ANIME',
      content_id: episode.anime_id,
      access_type: env.uploads.defaultAccess,
      is_active: true,
    });
  }
  await AnimeEpisode.updateOne({ _id: episode._id }, { is_published: true });
  await Anime.updateOne(
      { _id: episode.anime_id, is_published: false },
      { is_published: true },
  );
  clearStreamingCaches();
  invalidateCatalogCache();
}

export interface AddLinkInput {
  url: string;
  languageCode: string;
  /** Kept optional for backward compatibility with the admin form; ignored. */
  confirmRights?: boolean;
  /** Kept optional for backward compatibility with the admin form; ignored. */
  rightsReference?: string;
}

/** Shared tail: reuse-or-create the asset, publish, and return the result. */
async function upsertAndPublish(
    episodeId: string,
    source: IContentProvider,
    protocol: LinkProtocol | 'EMBED',
    languageCode: string,
    priority: number,
    reference: string,
) {
  const existing = await StreamingAsset.findOne({
    provider_id: source._id,
    external_asset_reference: reference,
  }).lean();
  if (existing && existing.episode_id !== episodeId) {
    const other = await AnimeEpisode.findById(existing.episode_id, {
      anime_id: 1,
      episode_number: 1,
    }).lean();
    const title = other
        ? (await Anime.findById(other.anime_id, { title: 1 }).lean())?.title
        : null;
    throw new AppError(
        'CONFLICT',
        `This link is already used for ${
            title ? `"${title}" episode ${other!.episode_number}` : 'another episode'
        }. One video file can belong to one episode only.`,
        { field: 'url' },
    );
  }
  const asset =
      existing ??
      (await createExternalAsset({
        episode_id: episodeId,
        provider_id: source._id,
        external_asset_reference: reference,
        protocol,
        language_code: languageCode,
        priority,
      }));
  if (existing && !existing.is_active) {
    await StreamingAsset.updateOne(
        { _id: existing._id },
        { is_active: true, availability: 'UNKNOWN', consecutive_failures: 0 },
    );
  }
  await makePlayable(
      source._id,
      episodeId,
      new Date(Date.now() + 10 * 365 * 86400_000),
  );
  return asset;
}

export async function addEpisodeLink(
    episodeId: string,
    input: AddLinkInput,
    _adminId: string,
) {
  const episode = await AnimeEpisode.findById(episodeId).lean();
  if (!episode) throw notFound('Episode');
  let url: URL;
  try {
    url = new URL(input.url.trim());
  } catch {
    throw new AppError('VALIDATION_FAILED', 'That is not a valid link.', {
      field: 'url',
    });
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AppError('VALIDATION_FAILED', 'The link must start with http:// or https://.', {
      field: 'url',
    });
  }
  const protocol = linkProtocol(url);
  if (!protocol) {
    throw new AppError(
        'VALIDATION_FAILED',
        'Paste a direct video link ending in .m3u8 (HLS), .mpd (DASH) or .mp4. Web pages and embedded players cannot be played by Mangawy.',
        { field: 'url' },
    );
  }

  const source = await sourceFor(url);
  const reference = url.toString();
  const asset = await upsertAndPublish(
      episodeId,
      source,
      protocol,
      input.languageCode,
      50,
      reference,
  );
  return {
    assetId: asset._id,
    protocol,
    source: { id: source._id, name: source.name, host: url.hostname },
    playable: true,
    problem: null,
  };
}

/**
 * "Official embed": the partner's own player page for an episode, shown inside
 * Mangawy (the website frames it, the app opens it in a web view). Stored and
 * published immediately; the browser decides whether it can be framed.
 */

///////////////////////////////////// Old Version Before add last update of Episodes /////////////////
// export async function addEpisodeEmbed(
//     episodeId: string,
//     input: AddLinkInput,
//     _adminId: string,
// ) {
//   const episode = await AnimeEpisode.findById(episodeId).lean();
//   if (!episode) throw notFound('Episode');
//   let url: URL;
//   try {
//     url = new URL(input.url.trim());
//   } catch {
//     throw new AppError('VALIDATION_FAILED', 'That is not a valid link.', {
//       field: 'url',
//     });
//   }
//   if (url.protocol !== 'https:' && url.protocol !== 'http:') {
//     throw new AppError('VALIDATION_FAILED', 'The link must start with http:// or https://.', {
//       field: 'url',
//     });
//   }
//   if (linkProtocol(url)) {
//     throw new AppError(
//         'VALIDATION_FAILED',
//         'This is a video file, not a player page. Use "Add link" for video files.',
//         { field: 'url' },
//     );
//   }
//
//   const source = await sourceFor(url, 'PARTNER_EMBED');
//   const reference = url.toString();
//   const asset = await upsertAndPublish(
//       episodeId,
//       source,
//       'EMBED',
//       input.languageCode,
//       30,
//       reference,
//   );
//   return {
//     assetId: asset._id,
//     protocol: 'EMBED' as const,
//     source: { id: source._id, name: source.name, host: url.hostname },
//     playable: true,
//     problem: null,
//   };
// }

///////////////////////////////////////// New Feature To know Episode Link /////////////////////////////
export async function addEpisodeEmbed(
    episodeId: string,
    input: AddLinkInput,
    _adminId: string,
) {
  const episode = await AnimeEpisode.findById(episodeId).lean();
  if (!episode) throw notFound('Episode');

  let url: URL;
  try {
    url = new URL(input.url.trim());
  } catch {
    throw new AppError('VALIDATION_FAILED', 'That is not a valid link.', { field: 'url' });
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AppError('VALIDATION_FAILED', 'The link must start with http:// or https://.', { field: 'url' });
  }
  if (linkProtocol(url)) {
    throw new AppError(
        'VALIDATION_FAILED',
        'This is a video file, not a player page. Use "Add link" for video files.',
        { field: 'url' },
    );
  }

  // ── لو الرابط من GarageBand → استخدم vidsrc-dlp يجيب الرابط الحقيقي ──
  if (url.hostname.includes('garageband.rocks')) {
    try {
      const anime = await Anime.findById(episode.anime_id).lean();
      if (!anime) throw notFound('Anime');

      // نجرب أكثر من اسم (title، original_title، alternative_titles)
      const titles: string[] = [
        anime.title,
        anime.original_title,
        ...((anime.alternative_titles as string[] | undefined) ?? []),
      ].filter((t): t is string => !!t);

      // نوع البيانات اللي راجعة من الـ microservice
      interface ResolvedStream {
        url: string;
        referer?: string;
        headers?: Record<string, string>;
        type?: string;
      }

      let resolved: ResolvedStream | null = null;

      for (const title of titles) {
        try {
          const r = await fetch('http://127.0.0.1:8765/resolve', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              title,
              season: 1,
              episode: episode.episode_number,
            }),
          });
          if (!r.ok) continue;

          const data = (await r.json()) as Partial<ResolvedStream>;
          if (data?.url) {
            resolved = {
              url: data.url,
              referer: data.referer,
              headers: data.headers,
              type: data.type,
            };
            break;
          }
        } catch {
          continue;
        }
      }

      if (resolved) {
        const realUrl = new URL(resolved.url);
        const source = await sourceFor(realUrl, 'LICENSED_ORIGIN');

        // خزّن الـ referer + origin في provider configuration
        await ContentProvider.updateOne(
            { _id: source._id },
            {
              $set: {
                'configuration.referer': resolved.referer ?? 'https://anyembed.xyz/',
                'configuration.origin': 'https://anyembed.xyz',
              },
            },
        );

        const asset = await upsertAndPublish(
            episodeId,
            source,
            'HLS',
            input.languageCode,
            50,
            resolved.url,
        );

        return {
          assetId: asset._id,
          protocol: 'HLS' as const,
          source: { id: source._id, name: source.name, host: realUrl.hostname },
          playable: true,
          problem: null,
        };
      }
    } catch (e) {
      console.warn('vidsrc resolve failed:', e);
    }
  }

  // ── fallback: احفظ الـ embed link زي ما هو ──
  const source = await sourceFor(url, 'PARTNER_EMBED');
  const asset = await upsertAndPublish(
      episodeId,
      source,
      'EMBED',
      input.languageCode,
      30,
      url.toString(),
  );
  return {
    assetId: asset._id,
    protocol: 'EMBED' as const,
    source: { id: source._id, name: source.name, host: url.hostname },
    playable: true,
    problem: null,
  };
}
//////////////////////////////////////////////////////////////////////////////////////////////////

/** Removes a link (deactivates the asset; the source row stays). */
export async function removeEpisodeLink(assetId: string) {
  const a = await StreamingAsset.findById(assetId);
  if (!a) throw notFound('Link');
  a.is_active = false;
  await a.save();
  clearStreamingCaches();
  invalidateCatalogCache();
  return { id: a._id, removed: true };
}
//-------------------------------- New Feature { Reset } ---------------------------------------------------
/** Permanently deletes every link/embed attached to any episode of a title. */
export async function resetTitleLinks(animeId: string) {
  // 1. Find every episode of this series/movie.
  const episodes = await AnimeEpisode.find({ anime_id: animeId }, { _id: 1 }).lean();
  const episodeIds = episodes.map((e) => e._id);

  // 2. Delete the StreamingAsset rows that hold pasted URLs / embeds.
  //    Only LICENSED_ORIGIN and PARTNER_EMBED assets are link/embed rows;
  //    MANGAWY_STORAGE assets are real uploads and are left alone.
  const linkAssets = await StreamingAsset.find(
      { episode_id: { $in: episodeIds }, external_asset_reference: { $ne: null } },
      { _id: 1, provider_id: 1 },
  ).lean();
  const assetIds = linkAssets.map((a) => a._id);

  await StreamingAsset.deleteMany({ _id: { $in: assetIds } });

  // 3. Drop the now-orphaned link/embed provider rows (no agreement, no assets left).
  const providerIds = [...new Set(linkAssets.map((a) => a.provider_id))];
  if (providerIds.length) {
    const orphans = await ContentProvider.find(
        { _id: { $in: providerIds }, adapter: { $in: ['LICENSED_ORIGIN', 'PARTNER_EMBED'] }, agreement: null },
        { _id: 1 },
    ).lean();
    const orphanIds = orphans.map((p) => p._id);
    if (orphanIds.length) {
      const stillUsed = await StreamingAsset.distinct('provider_id', { provider_id: { $in: orphanIds } });
      const unused = orphanIds.filter((id) => !stillUsed.includes(id));
      if (unused.length) await ContentProvider.deleteMany({ _id: { $in: unused } });
    }
  }

  // 4. Unpublish episodes that now have no active asset.
  const stillHasVideo = await StreamingAsset.distinct('episode_id', {
    episode_id: { $in: episodeIds },
    is_active: true,
  });
  const noVideo = episodeIds.filter((id) => !stillHasVideo.includes(id));
  if (noVideo.length) {
    await AnimeEpisode.updateMany({ _id: { $in: noVideo } }, { is_published: false });
  }

  clearStreamingCaches();
  invalidateCatalogCache();
  return { removedAssets: assetIds.length, removedProviders: providerIds.length, episodes: episodeIds.length };
}