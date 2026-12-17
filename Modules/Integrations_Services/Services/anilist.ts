// AniList metadata adapter (https://graphql.anilist.co): search, discovery
// lists, the full catalogue crawl, airing schedule and importing titles into
// Mangawy's catalogue. Metadata only: AniList has no video.
//
// AniList's limits (checked against the live API):
// - 30 requests/minute at present (90 normally); 429 + Retry-After when exceeded.
// - A query can page through at most 5000 entries (100 pages of 50), and
//   pageInfo.total is not reliable (it reports 5000 whenever more pages exist).
//   The full crawl therefore walks start-date ranges small enough to stay
//   under that depth, and splits a range further when it hits page 100.
// AniList's terms: attribute AniList, respect the rate limit, and contact
// them before heavy commercial use.
import type { AnyBulkWriteOperation } from 'mongoose';
import { env } from '../../../config/env';
import { AppError } from '../../../common/errors';
import { retry, sleep, TtlCache, withTimeout } from '../../../common/resilience';
import { logger, metrics } from '../../../infrastructure/observability';
import { Anime, AnimeEpisode, AnimeGenre, AnimeSeason, AnimeTranslation, Genre, type IAnime, type IAnimeEpisode } from '../../Anime_Services/Models';
import { MediaAsset, StorageProvider } from '../../Media_Services/Models';
import { ExternalContentId, ExternalSource, IntegrationSyncJob } from '../Models';

const log = logger('anilist');
const ENDPOINT = 'https://graphql.anilist.co';
const CDN_HOST = 's4.anilist.co';
const cache = new TtlCache<unknown>(500);
const MAX_EPISODE_SLOTS = 2000;
export const ANILIST_PAGE_SIZE = 50;
export const ANILIST_MAX_PAGE = 100;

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
  ) {
    super(message);
  }
}

/** Spaces requests evenly so a long crawl never trips AniList's limit. */
class RequestPacer {
  private next = 0;
  private chain: Promise<void> = Promise.resolve();
  constructor(private perMinute: () => number) {}
  /** Everyone waits behind a 429's Retry-After. */
  pause(ms: number) {
    this.next = Math.max(this.next, Date.now() + ms);
  }
  wait(signal?: AbortSignal): Promise<void> {
    const turn = this.chain.then(async () => {
      const gap = 60_000 / Math.max(1, this.perMinute());
      const now = Date.now();
      const at = Math.max(now, this.next);
      this.next = at + gap;
      if (at > now) await sleep(at - now, signal);
    });
    this.chain = turn.catch(() => undefined);
    return turn;
  }
}
const pacer = new RequestPacer(() => env.jobs.aniListRequestsPerMinute);

export type GqlFetch = typeof fetch;

let replacementFetch: GqlFetch | null = null;
/** Tests: answer AniList requests from recorded responses instead of the network. */
export function setAniListFetch(f: GqlFetch | null) {
  replacementFetch = f;
}

async function gql<T>(query: string, variables: Record<string, unknown>, opts: { fetchImpl?: GqlFetch; signal?: AbortSignal; patient?: boolean } = {}): Promise<T> {
  const fetchImpl = opts.fetchImpl ?? replacementFetch ?? fetch;
  const paced = !opts.fetchImpl && !replacementFetch;
  const started = performance.now();
  try {
    return await retry(
      async () => {
        if (paced) await pacer.wait(opts.signal);
        return withTimeout(
          20_000,
          async (signal) => {
            const res = await fetchImpl(ENDPOINT, { method: 'POST', signal, headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ query, variables }) });
            if (res.status === 429 || res.status >= 500) {
              const wait = Math.min(Number(res.headers.get('retry-after') ?? 0) || 60, 120) * 1000;
              await res.body?.cancel();
              if (res.status === 429) {
                pacer.pause(wait);
                metrics.inc('anilist_rate_limited_total');
              }
              throw new AniListError(`AniList answered ${res.status}`, res.status);
            }
            const json = (await res.json()) as { data?: T; errors?: { message: string; status?: number }[] };
            if (json.errors?.length) throw new AniListError(json.errors[0]!.message, json.errors[0]!.status ?? res.status);
            metrics.inc('anilist_requests_total', { outcome: 'ok' });
            return json.data as T;
          },
          opts.signal,
        );
      },
      {
        retries: opts.patient ? 6 : 2,
        baseMs: 1000,
        isRetryable: (e) => !opts.signal?.aborted && ((e as AniListError).status === 429 || (e as AniListError).status >= 500 || (e as Error).name === 'TimeoutError' || e instanceof TypeError),
      },
    );
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    metrics.inc('anilist_requests_total', { outcome: 'error' });
    log.warn('AniList request failed', { error: (e as Error).message });
    if ((e as AniListError).status === 404) throw new AppError('NOT_FOUND', 'AniList has no title with that id.');
    if ((e as AniListError).status === 400) throw new AppError('VALIDATION_FAILED', `AniList rejected the query: ${(e as Error).message}`);
    throw new AppError('PROVIDER_NOT_CONFIGURED', `AniList is not reachable: ${(e as Error).message}`);
  } finally {
    metrics.observe('anilist_request_ms', performance.now() - started);
  }
}

const MEDIA_FIELDS = `id idMal title { romaji english native } synonyms studios(isMain: true) { nodes { name } } format status season seasonYear episodes duration source isAdult countryOfOrigin
  genres averageScore popularity updatedAt coverImage { extraLarge large } bannerImage siteUrl
  startDate { year month day } endDate { year month day }`;
/** Fields for importing: summary fields plus synopsis, airing and episode titles. */
const IMPORT_FIELDS = `${MEDIA_FIELDS} description(asHtml: false) nextAiringEpisode { episode airingAt } streamingEpisodes { title }`;

export interface AniMedia {
  id: number;
  idMal: number | null;
  title: { romaji: string | null; english: string | null; native: string | null };
  synonyms?: string[] | null;
  studios?: { nodes: { name: string }[] } | null;
  format: string | null;
  status: string | null;
  season: string | null;
  seasonYear: number | null;
  episodes: number | null;
  duration: number | null;
  source: string | null;
  isAdult: boolean;
  countryOfOrigin?: string | null;
  genres: string[];
  averageScore: number | null;
  popularity: number | null;
  updatedAt?: number | null;
  coverImage: { extraLarge: string | null; large: string | null } | null;
  bannerImage: string | null;
  siteUrl: string;
  startDate: { year: number | null; month: number | null; day: number | null };
  endDate: { year: number | null; month: number | null; day: number | null };
  description?: string | null;
  nextAiringEpisode?: { episode: number; airingAt: number } | null;
  streamingEpisodes?: { title: string | null }[] | null;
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
  country: m.countryOfOrigin ?? null,
  studios: m.studios?.nodes.map((s) => s.name) ?? [],
});

// ── Listing ─────────────────────────────────────────────────────────────

export const DISCOVERY_KINDS = ['TRENDING', 'POPULAR', 'TOP_RATED', 'SEASONAL', 'UPCOMING', 'AIRING', 'GENRE', 'SEARCH'] as const;
export type DiscoveryKind = (typeof DISCOVERY_KINDS)[number];
/** Kept for the existing browse endpoint. */
export type BrowseKind = 'TRENDING' | 'POPULAR' | 'UPCOMING' | 'SEASONAL' | 'TOP_RATED' | 'AIRING';

export interface PageFilter {
  kind?: DiscoveryKind;
  search?: string;
  season?: string;
  year?: number;
  genre?: string;
  format?: string;
  status?: string;
  /** FuzzyDateInt bounds (YYYYMMDD), exclusive. */
  startAfter?: number;
  startBefore?: number;
  ids?: number[];
  includeAdult?: boolean;
  sort?: string;
}

function filterArgs(f: PageFilter) {
  const decl: string[] = ['$page: Int', '$perPage: Int'];
  const args: string[] = ['type: ANIME'];
  const vars: Record<string, unknown> = {};
  const add = (name: string, type: string, value: unknown) => {
    decl.push(`$${name}: ${type}`);
    args.push(`${name}: $${name}`);
    vars[name] = value;
  };
  if (!f.includeAdult) args.push('isAdult: false');
  let sort = f.sort;
  switch (f.kind) {
    case 'TRENDING':
      sort ??= 'TRENDING_DESC';
      break;
    case 'POPULAR':
      sort ??= 'POPULARITY_DESC';
      break;
    case 'TOP_RATED':
      sort ??= 'SCORE_DESC';
      break;
    case 'UPCOMING':
      add('status', 'MediaStatus', 'NOT_YET_RELEASED');
      sort ??= 'POPULARITY_DESC';
      break;
    case 'AIRING':
      add('status', 'MediaStatus', 'RELEASING');
      sort ??= 'POPULARITY_DESC';
      break;
    case 'SEASONAL':
      sort ??= 'POPULARITY_DESC';
      break;
    case 'SEARCH':
      sort ??= 'SEARCH_MATCH';
      break;
    case 'GENRE':
      sort ??= 'POPULARITY_DESC';
      break;
  }
  if (f.search) add('search', 'String', f.search);
  if (f.season) add('season', 'MediaSeason', f.season);
  if (f.year) add('seasonYear', 'Int', f.year);
  if (f.genre) add('genre', 'String', f.genre);
  if (f.format) add('format', 'MediaFormat', f.format);
  if (f.status && f.kind !== 'UPCOMING' && f.kind !== 'AIRING') add('status', 'MediaStatus', f.status);
  if (f.startAfter) add('startDate_greater', 'FuzzyDateInt', f.startAfter);
  if (f.startBefore) add('startDate_lesser', 'FuzzyDateInt', f.startBefore);
  if (f.ids) add('id_in', '[Int]', f.ids);
  args.push(`sort: [${sort ?? 'ID'}${sort && sort !== 'ID' ? ', ID' : ''}]`);
  return { decl: decl.join(', '), args: args.join(', '), vars };
}

/** One page (up to 50 titles) of AniList, with everything an import needs. */
export async function fetchAniListPage(f: PageFilter, page: number, opts: { signal?: AbortSignal; fields?: 'summary' | 'import'; perPage?: number; fetchImpl?: GqlFetch } = {}) {
  if (page > ANILIST_MAX_PAGE) throw new AppError('VALIDATION_FAILED', `AniList pages stop at ${ANILIST_MAX_PAGE}.`);
  const { decl, args, vars } = filterArgs(f);
  const fields = opts.fields === 'summary' ? MEDIA_FIELDS : IMPORT_FIELDS;
  const data = await gql<{ Page: { pageInfo: { hasNextPage: boolean }; media: AniMedia[] } }>(
    `query (${decl}) { Page(page: $page, perPage: $perPage) { pageInfo { hasNextPage } media(${args}) { ${fields} } } }`,
    { ...vars, page, perPage: opts.perPage ?? ANILIST_PAGE_SIZE },
    { signal: opts.signal, patient: true, fetchImpl: opts.fetchImpl },
  );
  return { media: data.Page.media, hasNextPage: data.Page.pageInfo.hasNextPage };
}

export async function searchAniList(q: string, page = 1) {
  return cache.wrap(`s:${q}:${page}`, 10 * 60_000, async () => {
    const r = await fetchAniListPage({ kind: 'SEARCH', search: q }, page, { fields: 'summary', perPage: 20 });
    return { items: r.media.map(summary), hasNextPage: r.hasNextPage };
  });
}

export async function browseAniList(kind: BrowseKind | DiscoveryKind, opts: { season?: string; year?: number; genre?: string; format?: string; page?: number } = {}) {
  const page = opts.page ?? 1;
  return cache.wrap(`b:${kind}:${opts.season}:${opts.year}:${opts.genre}:${opts.format}:${page}`, 10 * 60_000, async () => {
    const r = await fetchAniListPage({ kind, season: opts.season, year: opts.year, genre: opts.genre, format: opts.format }, page, { fields: 'summary', perPage: 20 });
    return { items: r.media.map(summary), hasNextPage: r.hasNextPage };
  });
}

export async function aniListGenres(): Promise<string[]> {
  return cache.wrap('genres', 24 * 3600_000, async () => (await gql<{ GenreCollection: string[] }>('query { GenreCollection }', {})).GenreCollection) as Promise<string[]>;
}

/** Episodes that aired in [from, to), with their titles' import fields. */
export async function fetchAiringSchedule(from: Date, to: Date, page: number, signal?: AbortSignal) {
  const data = await gql<{ Page: { pageInfo: { hasNextPage: boolean }; airingSchedules: { episode: number; airingAt: number; media: AniMedia | null }[] } }>(
    `query ($page: Int, $from: Int, $to: Int) { Page(page: $page, perPage: 50) { pageInfo { hasNextPage } airingSchedules(airingAt_greater: $from, airingAt_lesser: $to, sort: TIME) { episode airingAt media { ${IMPORT_FIELDS} } } } }`,
    { page, from: Math.floor(from.getTime() / 1000), to: Math.floor(to.getTime() / 1000) },
    { signal, patient: true },
  );
  return { items: data.Page.airingSchedules, hasNextPage: data.Page.pageInfo.hasNextPage };
}

// ── Importing ───────────────────────────────────────────────────────────

const FORMAT: Record<string, IAnime['format']> = { TV: 'TV', TV_SHORT: 'TV', MOVIE: 'MOVIE', SPECIAL: 'SPECIAL', OVA: 'OVA', ONA: 'ONA', MUSIC: 'MUSIC' };
const STATUS: Record<string, IAnime['status']> = { FINISHED: 'FINISHED', RELEASING: 'RELEASING', NOT_YET_RELEASED: 'NOT_YET_RELEASED', CANCELLED: 'CANCELLED', HIATUS: 'RELEASING' };
const SOURCE: Record<string, NonNullable<IAnime['source_material']>> = { MANGA: 'MANGA', LIGHT_NOVEL: 'LIGHT_NOVEL', NOVEL: 'NOVEL', ORIGINAL: 'ORIGINAL', VIDEO_GAME: 'GAME', GAME: 'GAME' };
const date = (d: { year: number | null; month: number | null; day: number | null }) => (d.year ? new Date(Date.UTC(d.year, (d.month ?? 1) - 1, d.day ?? 1)) : null);
const plain = (html: string | null | undefined) =>
  html ? html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&').replace(/\n{3,}/g, '\n\n').trim() : null;
const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const sourceCache = new Map<string, string>();
async function sourceId(name: string, base: string): Promise<string> {
  const hit = sourceCache.get(name);
  if (hit && (await ExternalSource.exists({ _id: hit }))) return hit;
  const s = await ExternalSource.findOneAndUpdate({ name }, { $setOnInsert: { name, source_type: 'ANIME_METADATA', base_url: base, configuration: {}, is_active: true } }, { upsert: true, returnDocument: 'after' }).orFail();
  sourceCache.set(name, s._id);
  return s._id;
}
export const aniListSourceId = () => sourceId('AniList', ENDPOINT);
export const malSourceId = () => sourceId('MyAnimeList', 'https://myanimelist.net');

let cdnStorageId: string | null = null;
/** Registers an AniList CDN image as a PUBLIC media asset (no bytes copied). */
async function cdnImage(url: string | null): Promise<string | null> {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.hostname !== CDN_HOST || u.protocol !== 'https:') return null;
  if (!cdnStorageId || !(await StorageProvider.exists({ _id: cdnStorageId }))) {
    cdnStorageId = (
      await StorageProvider.findOneAndUpdate(
        { name: 'AniList CDN' },
        { $setOnInsert: { name: 'AniList CDN', provider_type: 'OTHER', configuration: { public_base_url: `https://${CDN_HOST}/` }, is_active: true } },
        { upsert: true, returnDocument: 'after' },
      ).orFail()
    )._id;
  }
  const key = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
  const file = key.split('/').pop() ?? 'image';
  const ext = (file.split('.').pop() ?? 'jpg').toLowerCase();
  const asset = await MediaAsset.findOneAndUpdate(
    { storage_key: key },
    { $setOnInsert: { storage_provider_id: cdnStorageId, storage_key: key, file_name: file, mime_type: ext === 'png' ? 'image/png' : 'image/jpeg', file_extension: ext, file_size_bytes: 0, media_type: 'IMAGE', processing_status: 'READY', visibility: 'PUBLIC' } },
    { upsert: true, returnDocument: 'after' },
  ).orFail();
  return asset._id;
}

/** "Episode 12 - The Title" → { 12: "The Title" } (AniList relays official streaming sites' episode titles). */
export function episodeTitles(m: AniMedia): Map<number, string> {
  const out = new Map<number, string>();
  for (const e of m.streamingEpisodes ?? []) {
    const match = e.title?.match(/^\s*(?:Episode|Ep\.?)\s*(\d{1,5})\s*[-–—:]\s*(.+?)\s*$/i);
    if (match) out.set(Number(match[1]), match[2]!.slice(0, 255));
  }
  return out;
}

/** Episodes known to exist: the total once known, else everything aired so far. */
export function expectedEpisodes(m: Pick<AniMedia, 'episodes' | 'nextAiringEpisode' | 'status'>): number {
  const aired = m.nextAiringEpisode ? Math.max(0, m.nextAiringEpisode.episode - 1) : 0;
  return Math.min(Math.max(m.episodes ?? 0, aired, m.status === 'FINISHED' && !m.episodes ? 1 : 0), MAX_EPISODE_SLOTS);
}

export interface UpsertOutcome {
  anilistId: number;
  animeId: string;
  title: string;
  created: boolean;
  episodesCreated: number;
  episodesTitled: number;
  matchedBy: 'ANILIST' | 'MAL' | 'NEW';
}

/**
 * Creates or refreshes the Mangawy title for one AniList record. Duplicates
 * are avoided by the AniList id mapping first and the MyAnimeList id second
 * (a title imported earlier through another source). New titles and episode
 * slots stay unpublished until an admin publishes them; admin-edited episode
 * titles are never overwritten.
 */
export async function upsertAniListMedia(m: AniMedia): Promise<UpsertOutcome> {
  const [anilistSrc, malSrc] = await Promise.all([aniListSourceId(), malSourceId()]);
  let matchedBy: UpsertOutcome['matchedBy'] = 'ANILIST';
  let mapping = await ExternalContentId.findOne({ source_id: anilistSrc, content_type: 'ANIME', external_id: String(m.id) }).lean();
  if (!mapping && m.idMal) {
    mapping = await ExternalContentId.findOne({ source_id: malSrc, content_type: 'ANIME', external_id: String(m.idMal) }).lean();
    if (mapping) matchedBy = 'MAL';
  }
  const next = m.nextAiringEpisode ?? null;
  const fields: Partial<IAnime> = {
    title: (m.title.english ?? m.title.romaji ?? m.title.native ?? `AniList ${m.id}`).slice(0, 255),
    original_title: m.title.native?.slice(0, 255) ?? null,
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
    next_episode_number: next?.episode ?? null,
    next_episode_at: next ? new Date(next.airingAt * 1000) : null,
    alternative_titles: [...new Set([m.title.romaji, m.title.english, m.title.native, ...(m.synonyms ?? [])].filter((t): t is string => !!t?.trim()).map((t) => t.trim().slice(0, 255)))].slice(0, 30),
  };
  if (m.studios) fields.studios = m.studios.nodes.map((s) => s.name.slice(0, 120)).slice(0, 10);
  if (m.description !== undefined) fields.synopsis = plain(m.description);
  let anime = mapping ? await Anime.findById(mapping.internal_content_id) : null;
  const created = !anime;
  if (anime) {
    anime.set(fields);
    // A new synopsis means new story text (and maybe cast): enrich again.
    if (anime.isModified('synopsis')) anime.enriched_at = null;
  }
  else {
    // Catalogue titles are listed straight away (episodes show "video coming
    // soon" until an upload is processed) unless CATALOG_AUTO_PUBLISH=0.
    anime = new Anime({ ...fields, is_published: env.catalog.autoPublish && !m.isAdult });
    matchedBy = 'NEW';
  }
  await anime.save();

  if (m.genres.length) {
    const genres = await Promise.all(m.genres.map((name) => Genre.findOneAndUpdate({ name }, { $setOnInsert: { name, slug: slugify(name) } }, { upsert: true, returnDocument: 'after' }).orFail()));
    await AnimeGenre.bulkWrite(genres.map((g) => ({ updateOne: { filter: { anime_id: anime._id, genre_id: g._id }, update: { $setOnInsert: { anime_id: anime._id, genre_id: g._id } }, upsert: true } })));
  }
  if (m.title.english) await AnimeTranslation.updateOne({ anime_id: anime._id, language_code: 'en' }, { $set: { title: m.title.english.slice(0, 255), ...(fields.synopsis !== undefined ? { synopsis: fields.synopsis } : {}) } }, { upsert: true });
  if (m.title.native) await AnimeTranslation.updateOne({ anime_id: anime._id, language_code: 'ja' }, { $set: { title: m.title.native.slice(0, 255) } }, { upsert: true });

  // Season 1 and unpublished episode slots, so licensed video can be attached.
  const season = await AnimeSeason.findOneAndUpdate(
    { anime_id: anime._id, season_number: 1 },
    { $setOnInsert: { anime_id: anime._id, season_number: 1, title: null }, $set: { episode_count: m.episodes, start_date: fields.start_date, end_date: fields.end_date } },
    { upsert: true, returnDocument: 'after' },
  ).orFail();
  const count = expectedEpisodes(m);
  const titles = episodeTitles(m);
  const ops: AnyBulkWriteOperation<IAnimeEpisode>[] = [];
  for (let n = 1; n <= count; n++) {
    ops.push({
      updateOne: {
        filter: { anime_season_id: season._id, episode_number: n },
        update: { $setOnInsert: { _id: crypto.randomUUID(), anime_season_id: season._id, anime_id: anime._id, episode_number: n, title: titles.get(n) ?? null, duration_seconds: m.duration ? m.duration * 60 : null, is_published: anime.is_published } },
        upsert: true,
      },
    });
  }
  let episodesCreated = 0;
  let episodesTitled = 0;
  for (let i = 0; i < ops.length; i += 1000) episodesCreated += (await AnimeEpisode.bulkWrite(ops.slice(i, i + 1000), { ordered: false })).upsertedCount;
  if (titles.size) {
    // Fill titles that are still empty (never overwrite a title an admin set).
    const fill = [...titles].filter(([n]) => n <= count).map(([n, title]) => ({ updateOne: { filter: { anime_season_id: season._id, episode_number: n, title: null }, update: { $set: { title } } } }));
    for (let i = 0; i < fill.length; i += 1000) episodesTitled += (await AnimeEpisode.bulkWrite(fill.slice(i, i + 1000), { ordered: false })).modifiedCount;
  }

  const now = new Date();
  await ExternalContentId.updateOne(
    { source_id: anilistSrc, content_type: 'ANIME', external_id: String(m.id) },
    { $set: { internal_content_id: anime._id, external_url: m.siteUrl, last_synced_at: now } },
    { upsert: true },
  );
  if (m.idMal) {
    await ExternalContentId.updateOne(
      { source_id: malSrc, content_type: 'ANIME', external_id: String(m.idMal) },
      { $set: { internal_content_id: anime._id, external_url: `https://myanimelist.net/anime/${m.idMal}`, last_synced_at: now } },
      { upsert: true },
    ).catch((e: { code?: number }) => {
      // Two AniList entries can share a MAL id; keep the first mapping.
      if (e.code !== 11000) throw e;
    });
  }
  metrics.inc('anilist_imports_total', { outcome: created ? 'created' : 'updated' });
  return { anilistId: m.id, animeId: anime._id, title: anime.title, created, episodesCreated, episodesTitled, matchedBy };
}

// ── Cast, themes (tags) ────────────────────────────────────────────────

export interface AniName { full: string | null; native: string | null; alternative?: (string | null)[] | null }
export interface AniCastMedia {
  id: number;
  tags: { name: string; rank: number | null; isMediaSpoiler: boolean; isGeneralSpoiler: boolean; isAdult: boolean }[] | null;
  characters: {
    edges: {
      role: 'MAIN' | 'SUPPORTING' | 'BACKGROUND' | null;
      node: { id: number; name: AniName; image: { medium: string | null } | null; favourites: number | null } | null;
      voiceActors: { id: number; name: AniName; image: { medium: string | null } | null; languageV2: string | null; favourites: number | null }[] | null;
    }[];
  } | null;
}

const CAST_FIELDS = `id tags { name rank isMediaSpoiler isGeneralSpoiler isAdult }
  characters(sort: [ROLE, RELEVANCE, ID], perPage: 12) { edges { role node { id name { full native alternative } image { medium } favourites }
    voiceActors(language: JAPANESE, sort: [RELEVANCE, ID]) { id name { full native } image { medium } languageV2 favourites } } }`;

/** Themes and main cast (Japanese voice actors) of up to 50 titles in one request. */
export async function fetchCastBatch(anilistIds: number[], opts: { signal?: AbortSignal } = {}): Promise<AniCastMedia[]> {
  if (!anilistIds.length) return [];
  const data = await gql<{ Page: { media: AniCastMedia[] } }>(
    `query ($ids: [Int], $perPage: Int) { Page(page: 1, perPage: $perPage) { media(id_in: $ids, type: ANIME) { ${CAST_FIELDS} } } }`,
    { ids: anilistIds.slice(0, 50), perPage: Math.min(50, anilistIds.length) },
    { signal: opts.signal, patient: true },
  );
  return data.Page.media;
}

/** Imports (or refreshes) one AniList title. */
export async function importFromAniList(anilistId: number, fetchImpl?: GqlFetch) {
  const src = await aniListSourceId();
  const job = await IntegrationSyncJob.create({ source_id: src, sync_type: 'ANILIST_IMPORT', status: 'RUNNING', started_at: new Date() });
  try {
    const data = await gql<{ Media: AniMedia | null }>(`query ($id: Int) { Media(id: $id, type: ANIME) { ${IMPORT_FIELDS} } }`, { id: anilistId }, { fetchImpl });
    const m = data.Media;
    if (!m) throw new AppError('NOT_FOUND', 'AniList has no title with that id.');
    const out = await upsertAniListMedia(m);
    await IntegrationSyncJob.updateOne({ _id: job._id }, { status: 'COMPLETED', records_processed: 1, completed_at: new Date() });
    return { ...out, jobId: job._id };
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

/** Splits [startAfter, startBefore) start-date windows for the full crawl. */
export interface CrawlPartition {
  label: string;
  startAfter?: number;
  startBefore?: number;
  status?: string;
  format?: string;
}

export function crawlPartitions(fromYear: number, toYear: number): CrawlPartition[] {
  const parts: CrawlPartition[] = [{ label: `before ${fromYear}`, startBefore: fromYear * 10000 }];
  for (let y = fromYear; y <= toYear; y++) parts.push({ label: String(y), startAfter: (y - 1) * 10000 + 1231, startBefore: (y + 1) * 10000 });
  parts.push({ label: `after ${toYear}`, startAfter: toYear * 10000 + 1231 });
  // Titles with no start date at all (mostly announced, not yet scheduled).
  parts.push({ label: 'announced, no date', status: 'NOT_YET_RELEASED' });
  return parts;
}

const FORMATS = ['TV', 'TV_SHORT', 'MOVIE', 'SPECIAL', 'OVA', 'ONA', 'MUSIC'];
/** A partition too deep for AniList's 5000-entry cap: months for a year, then formats. */
export function splitPartition(p: CrawlPartition): CrawlPartition[] {
  if (p.format) return [];
  const y = p.startAfter ? Math.floor(p.startAfter / 10000) + 1 : null;
  const isYear = y && p.startBefore === (y + 1) * 10000;
  if (isYear) {
    return Array.from({ length: 12 }, (_, i) => ({ label: `${y}-${String(i + 1).padStart(2, '0')}`, startAfter: i === 0 ? p.startAfter : y * 10000 + i * 100 + 99, startBefore: y * 10000 + (i + 1) * 100 + 99 }))
      .map((m, i, all) => (i === all.length - 1 ? { ...m, startBefore: p.startBefore } : m))
      .concat([{ label: `${y} (month unknown)`, startAfter: y * 10000 - 1, startBefore: y * 10000 + 1 }]);
  }
  return FORMATS.map((format) => ({ ...p, label: `${p.label} ${format}`, format }));
}
