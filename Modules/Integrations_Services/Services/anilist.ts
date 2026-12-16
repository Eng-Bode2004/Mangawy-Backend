// AniList metadata adapter (https://graphql.anilist.co): search, discovery
// lists (trending / popular / upcoming / seasonal) and importing a title's
// metadata into Mangawy's catalogue. Metadata only: AniList has no video.
// AniList's terms: attribute AniList, respect ~90 req/min, and contact them
// before heavy commercial use.
import { AppError } from '../../../common/errors';
import { retry, sleep, TtlCache, withTimeout } from '../../../common/resilience';
import { logger, metrics } from '../../../infrastructure/observability';
import { Anime, AnimeEpisode, AnimeGenre, AnimeSeason, AnimeTranslation, Genre, type IAnime } from '../../Anime_Services/Models';
import { MediaAsset, StorageProvider } from '../../Media_Services/Models';
import { ExternalContentId, ExternalSource, IntegrationSyncJob } from '../Models';

const log = logger('anilist');
const ENDPOINT = 'https://graphql.anilist.co';
const CDN_HOST = 's4.anilist.co';
const cache = new TtlCache<unknown>(500);

export const ANILIST_CAPABILITIES = {
  search: true,
  details: true,
  seasons: false,
  episodes: true,
  sources: false,
  resolve: false,
  subtitles: false,
  qualities: false,
  skipTimes: false,
  health: true,
  languages: ['en', 'ja'],
  protocols: [] as string[],
};

class AniListError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter = 0,
  ) {
    super(message);
  }
}

async function gql<T>(query: string, variables: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Promise<T> {
  const started = performance.now();
  try {
    return await retry(
      () =>
        withTimeout(10_000, async (signal) => {
          const res = await fetchImpl(ENDPOINT, { method: 'POST', signal, headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ query, variables }) });
          if (res.status === 429 || res.status >= 500) {
            const wait = Number(res.headers.get('retry-after') ?? 0);
            if (wait) await sleep(Math.min(wait, 30) * 1000);
            throw new AniListError(`AniList answered ${res.status}`, res.status, wait);
          }
          const json = (await res.json()) as { data?: T; errors?: { message: string; status?: number }[] };
          if (json.errors?.length) throw new AniListError(json.errors[0]!.message, json.errors[0]!.status ?? res.status);
          return json.data as T;
        }),
      { retries: 2, baseMs: 400, isRetryable: (e) => (e as AniListError).status === 429 || (e as AniListError).status >= 500 || (e as Error).name === 'TimeoutError' },
    );
  } catch (e) {
    metrics.inc('anilist_requests_total', { outcome: 'error' });
    log.warn('AniList request failed', { error: (e as Error).message });
    if ((e as AniListError).status === 404) throw new AppError('NOT_FOUND', 'AniList has no title with that id.');
    throw new AppError('PROVIDER_NOT_CONFIGURED', `AniList is not reachable: ${(e as Error).message}`);
  } finally {
    metrics.observe('anilist_request_ms', performance.now() - started);
  }
}

const MEDIA_FIELDS = `id idMal title { romaji english native } format status season seasonYear episodes duration source isAdult
  genres averageScore popularity coverImage { extraLarge large } bannerImage siteUrl
  startDate { year month day } endDate { year month day }`;

interface AniMedia {
  id: number;
  idMal: number | null;
  title: { romaji: string | null; english: string | null; native: string | null };
  format: string | null;
  status: string | null;
  season: string | null;
  seasonYear: number | null;
  episodes: number | null;
  duration: number | null;
  source: string | null;
  isAdult: boolean;
  genres: string[];
  averageScore: number | null;
  popularity: number | null;
  coverImage: { extraLarge: string | null; large: string | null } | null;
  bannerImage: string | null;
  siteUrl: string;
  startDate: { year: number | null; month: number | null; day: number | null };
  endDate: { year: number | null; month: number | null; day: number | null };
  description?: string | null;
}

const summary = (m: AniMedia) => ({
  anilistId: m.id,
  malId: m.idMal,
  title: m.title.english ?? m.title.romaji ?? m.title.native ?? `AniList ${m.id}`,
  romajiTitle: m.title.romaji,
  nativeTitle: m.title.native,
  format: m.format,
  status: m.status,
  season: m.season,
  seasonYear: m.seasonYear,
  episodes: m.episodes,
  genres: m.genres,
  averageScore: m.averageScore,
  popularity: m.popularity,
  coverUrl: m.coverImage?.large ?? null,
  siteUrl: m.siteUrl,
  isAdult: m.isAdult,
});

export async function searchAniList(q: string, page = 1) {
  return cache.wrap(`s:${q}:${page}`, 10 * 60_000, async () => {
    const data = await gql<{ Page: { pageInfo: { total: number; hasNextPage: boolean }; media: AniMedia[] } }>(
      `query ($q: String, $page: Int) { Page(page: $page, perPage: 20) { pageInfo { total hasNextPage } media(search: $q, type: ANIME, sort: SEARCH_MATCH) { ${MEDIA_FIELDS} } } }`,
      { q, page },
    );
    return { items: data.Page.media.map(summary), hasNextPage: data.Page.pageInfo.hasNextPage };
  });
}

export type BrowseKind = 'TRENDING' | 'POPULAR' | 'UPCOMING' | 'SEASONAL';

export async function browseAniList(kind: BrowseKind, opts: { season?: string; year?: number; page?: number } = {}) {
  const page = opts.page ?? 1;
  const vars: Record<string, unknown> = { page };
  let args = 'type: ANIME, isAdult: false';
  if (kind === 'TRENDING') args += ', sort: TRENDING_DESC';
  if (kind === 'POPULAR') args += ', sort: POPULARITY_DESC';
  if (kind === 'UPCOMING') args += ', status: NOT_YET_RELEASED, sort: POPULARITY_DESC';
  if (kind === 'SEASONAL') {
    args += ', season: $season, seasonYear: $year, sort: POPULARITY_DESC';
    vars.season = opts.season;
    vars.year = opts.year;
  }
  const decl = kind === 'SEASONAL' ? '($page: Int, $season: MediaSeason, $year: Int)' : '($page: Int)';
  return cache.wrap(`b:${kind}:${opts.season}:${opts.year}:${page}`, 10 * 60_000, async () => {
    const data = await gql<{ Page: { pageInfo: { hasNextPage: boolean }; media: AniMedia[] } }>(
      `query ${decl} { Page(page: $page, perPage: 20) { pageInfo { hasNextPage } media(${args}) { ${MEDIA_FIELDS} } } }`,
      vars,
    );
    return { items: data.Page.media.map(summary), hasNextPage: data.Page.pageInfo.hasNextPage };
  });
}

const FORMAT: Record<string, IAnime['format']> = { TV: 'TV', TV_SHORT: 'TV', MOVIE: 'MOVIE', SPECIAL: 'SPECIAL', OVA: 'OVA', ONA: 'ONA', MUSIC: 'MUSIC' };
const STATUS: Record<string, IAnime['status']> = { FINISHED: 'FINISHED', RELEASING: 'RELEASING', NOT_YET_RELEASED: 'NOT_YET_RELEASED', CANCELLED: 'CANCELLED', HIATUS: 'RELEASING' };
const SOURCE: Record<string, NonNullable<IAnime['source_material']>> = { MANGA: 'MANGA', LIGHT_NOVEL: 'LIGHT_NOVEL', NOVEL: 'NOVEL', ORIGINAL: 'ORIGINAL', VIDEO_GAME: 'GAME', GAME: 'GAME' };
const date = (d: { year: number | null; month: number | null; day: number | null }) => (d.year ? new Date(Date.UTC(d.year, (d.month ?? 1) - 1, d.day ?? 1)) : null);
const plain = (html: string | null | undefined) =>
  html ? html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&').replace(/\n{3,}/g, '\n\n').trim() : null;
const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

async function source(name: string, base: string) {
  return ExternalSource.findOneAndUpdate({ name }, { $setOnInsert: { name, source_type: 'ANIME_METADATA', base_url: base, configuration: {}, is_active: true } }, { upsert: true, returnDocument: 'after' }).orFail();
}

/** Registers an AniList CDN image as a PUBLIC media asset (no bytes copied). */
async function cdnImage(url: string | null): Promise<string | null> {
  if (!url) return null;
  const u = new URL(url);
  if (u.hostname !== CDN_HOST) return null;
  const storage = await StorageProvider.findOneAndUpdate(
    { name: 'AniList CDN' },
    { $setOnInsert: { name: 'AniList CDN', provider_type: 'OTHER', configuration: { public_base_url: `https://${CDN_HOST}/` }, is_active: true } },
    { upsert: true, returnDocument: 'after' },
  ).orFail();
  const key = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
  const file = key.split('/').pop() ?? 'image';
  const ext = (file.split('.').pop() ?? 'jpg').toLowerCase();
  const asset = await MediaAsset.findOneAndUpdate(
    { storage_key: key },
    { $setOnInsert: { storage_provider_id: storage._id, storage_key: key, file_name: file, mime_type: ext === 'png' ? 'image/png' : 'image/jpeg', file_extension: ext, file_size_bytes: 0, media_type: 'IMAGE', processing_status: 'READY', visibility: 'PUBLIC' } },
    { upsert: true, returnDocument: 'after' },
  ).orFail();
  return asset._id;
}

/** Imports (or refreshes) one AniList title. New titles stay unpublished until an admin publishes them. */
export async function importFromAniList(anilistId: number, fetchImpl: typeof fetch = fetch) {
  const src = await source('AniList', ENDPOINT);
  const job = await IntegrationSyncJob.create({ source_id: src._id, sync_type: 'ANILIST_IMPORT', status: 'RUNNING', started_at: new Date() });
  try {
    const data = await gql<{ Media: AniMedia | null }>(`query ($id: Int) { Media(id: $id, type: ANIME) { ${MEDIA_FIELDS} description(asHtml: false) } }`, { id: anilistId }, fetchImpl);
    const m = data.Media;
    if (!m) throw new AppError('NOT_FOUND', 'AniList has no title with that id.');
    const mapping = await ExternalContentId.findOne({ source_id: src._id, content_type: 'ANIME', external_id: String(m.id) }).lean();
    const fields = {
      title: (m.title.english ?? m.title.romaji ?? m.title.native ?? `AniList ${m.id}`).slice(0, 255),
      original_title: m.title.native?.slice(0, 255) ?? null,
      synopsis: plain(m.description),
      format: FORMAT[m.format ?? ''] ?? 'TV',
      status: STATUS[m.status ?? ''] ?? 'NOT_YET_RELEASED',
      season: (m.season as IAnime['season']) ?? null,
      season_year: m.seasonYear,
      episode_count: m.episodes,
      episode_duration_minutes: m.duration,
      source_material: SOURCE[m.source ?? ''] ?? (m.source ? 'OTHER' : null),
      age_rating: m.isAdult ? '18+' : null,
      start_date: date(m.startDate),
      end_date: date(m.endDate),
      cover_media_id: await cdnImage(m.coverImage?.extraLarge ?? m.coverImage?.large ?? null),
      banner_media_id: await cdnImage(m.bannerImage),
      average_score: m.averageScore != null ? m.averageScore / 10 : null,
      popularity_score: m.popularity ?? 0,
    };
    let created = false;
    let anime = mapping ? await Anime.findById(mapping.internal_content_id) : null;
    if (anime) anime.set(fields);
    else {
      anime = new Anime({ ...fields, is_published: false });
      created = true;
    }
    await anime.save();
    for (const name of m.genres) {
      const g = await Genre.findOneAndUpdate({ name }, { $setOnInsert: { name, slug: slugify(name) } }, { upsert: true, returnDocument: 'after' }).orFail();
      await AnimeGenre.updateOne({ anime_id: anime._id, genre_id: g._id }, { $setOnInsert: { anime_id: anime._id, genre_id: g._id } }, { upsert: true });
    }
    if (m.title.english) await AnimeTranslation.updateOne({ anime_id: anime._id, language_code: 'en' }, { $set: { title: m.title.english.slice(0, 255), synopsis: fields.synopsis } }, { upsert: true });
    if (m.title.native) await AnimeTranslation.updateOne({ anime_id: anime._id, language_code: 'ja' }, { $set: { title: m.title.native.slice(0, 255) } }, { upsert: true });
    // Season 1 and unpublished episode slots, so licensed video can be attached.
    const season = await AnimeSeason.findOneAndUpdate(
      { anime_id: anime._id, season_number: 1 },
      { $setOnInsert: { anime_id: anime._id, season_number: 1, title: null }, $set: { episode_count: m.episodes, start_date: fields.start_date, end_date: fields.end_date } },
      { upsert: true, returnDocument: 'after' },
    ).orFail();
    let episodesCreated = 0;
    const count = Math.min(m.episodes ?? 0, 2000);
    for (let n = 1; n <= count; n++) {
      const r = await AnimeEpisode.updateOne(
        { anime_season_id: season._id, episode_number: n },
        { $setOnInsert: { anime_season_id: season._id, anime_id: anime._id, episode_number: n, duration_seconds: m.duration ? m.duration * 60 : null, is_published: false } },
        { upsert: true },
      );
      episodesCreated += r.upsertedCount;
    }
    const now = new Date();
    await ExternalContentId.updateOne(
      { source_id: src._id, content_type: 'ANIME', external_id: String(m.id) },
      { $set: { internal_content_id: anime._id, external_url: m.siteUrl, last_synced_at: now } },
      { upsert: true },
    );
    if (m.idMal) {
      const mal = await source('MyAnimeList', 'https://myanimelist.net');
      await ExternalContentId.updateOne(
        { source_id: mal._id, content_type: 'ANIME', external_id: String(m.idMal) },
        { $set: { internal_content_id: anime._id, external_url: `https://myanimelist.net/anime/${m.idMal}`, last_synced_at: now } },
        { upsert: true },
      );
    }
    await IntegrationSyncJob.updateOne({ _id: job._id }, { status: 'COMPLETED', records_processed: 1, completed_at: new Date() });
    metrics.inc('anilist_imports_total', { outcome: created ? 'created' : 'updated' });
    return { animeId: anime._id, created, episodesCreated, title: anime.title, jobId: job._id };
  } catch (e) {
    await IntegrationSyncJob.updateOne({ _id: job._id }, { status: 'FAILED', records_failed: 1, error_message: (e as Error).message.slice(0, 4000), completed_at: new Date() });
    throw e;
  }
}

export async function aniListHealth() {
  const started = performance.now();
  try {
    await gql<{ Media: { id: number } }>('query { Media(id: 1, type: ANIME) { id } }', {});
    return { ok: true, latencyMs: Math.round(performance.now() - started) };
  } catch (e) {
    return { ok: false, latencyMs: Math.round(performance.now() - started), message: (e as Error).message };
  }
}
