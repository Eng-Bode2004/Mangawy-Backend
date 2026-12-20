// Catalogue synchronisation jobs: Mangawy builds and maintains its anime
// catalogue from AniList without anyone adding titles by hand.
//
//   catalog.discover  one discovery list (trending, popular, seasonal, top
//                     rated, airing, upcoming, genre, search), N pages
//   catalog.crawl     the whole AniList catalogue, resumable (checkpointed)
//   catalog.refresh   re-sync titles whose metadata is oldest (50 per request)
//   catalog.airing    episodes that aired recently: new episode records and
//                     newly released titles
//   catalog.audit     episodes waiting for video, possible duplicate titles
//
// Every run is also recorded in integration_sync_jobs for the sync history.
import { env } from '../../../config/env';
import { NonRetryableJobError, registerJobHandler, scheduleRecurring, type JobContext, schedulerRunning } from '../../../infrastructure/queue/jobs';
import { logger } from '../../../infrastructure/observability';
import { Anime, AnimeEpisode } from '../../Anime_Services/Models';
import { ContentProvider, StreamingAsset } from '../../Content_Access_Services/Models';
import { ExternalContentId, IntegrationSyncJob } from '../Models';
import {
  ANILIST_MAX_PAGE,
  aniListSourceId,
  crawlPartitions,
  DISCOVERY_KINDS,
  fetchAiringSchedule,
  fetchAniListPage,
  splitPartition,
  upsertAniListMedia,
  type AniMedia,
  type CrawlPartition,
  type DiscoveryKind,
  type PageFilter,
} from './anilist';
import { enrichCatalogue, type EnrichPayload } from './enrich';

const log = logger('catalog-sync');

export const CATALOG_JOB_TYPES = ['catalog.discover', 'catalog.crawl', 'catalog.refresh', 'catalog.airing', 'catalog.enrich', 'catalog.audit'] as const;

type Tally = {
  discovered: number;
  created: number;
  updated: number;
  episodesCreated: number;
  episodesTitled: number;
  failed: number;
  duplicatesMerged: number;
  requests: number;
};
const emptyTally = (): Tally => ({ discovered: 0, created: 0, updated: 0, episodesCreated: 0, episodesTitled: 0, failed: 0, duplicatesMerged: 0, requests: 0 });

/** Wraps a job run in an integration_sync_jobs record. */
async function recorded<T extends Tally>(syncType: string, ctx: JobContext<unknown>, run: (tally: T) => Promise<Record<string, unknown>>, init: T): Promise<Record<string, unknown>> {
  const record = await IntegrationSyncJob.create({ source_id: await aniListSourceId(), sync_type: syncType, status: 'RUNNING', started_at: new Date() });
  const tally = init;
  try {
    const extra = await run(tally);
    await IntegrationSyncJob.updateOne({ _id: record._id }, { status: 'COMPLETED', records_processed: tally.discovered, records_failed: tally.failed, completed_at: new Date() });
    return { ...(tally as Record<string, unknown>), ...extra, syncRecordId: record._id };
  } catch (e) {
    await IntegrationSyncJob.updateOne(
      { _id: record._id },
      { status: 'FAILED', records_processed: tally.discovered, records_failed: tally.failed, error_message: `${(e as Error).message}`.slice(0, 4000), completed_at: new Date() },
    );
    // Partial results stay: the next attempt resumes from the job's checkpoint.
    log.warn('Catalogue sync failed', { syncType, jobId: ctx.jobId, ...(tally as Record<string, unknown>), error: (e as Error).message });
    throw e;
  }
}

/** Imports one page of titles; a bad record is counted, not fatal. */
async function importPage(media: AniMedia[], tally: Tally, signal: AbortSignal) {
  for (const m of media) {
    signal.throwIfAborted();
    if (m.isAdult && !env.catalog.includeAdult) continue;
    tally.discovered++;
    try {
      const out = await upsertAniListMedia(m);
      if (out.created) tally.created++;
      else tally.updated++;
      if (out.matchedBy === 'MAL') tally.duplicatesMerged++;
      tally.episodesCreated += out.episodesCreated;
      tally.episodesTitled += out.episodesTitled;
    } catch (e) {
      tally.failed++;
      log.warn('Could not import AniList title', { anilistId: m.id, error: (e as Error).message });
    }
  }
}

// ── catalog.discover ───────────────────────────────────────────────────

export interface DiscoverPayload {
  kind: DiscoveryKind;
  season?: string;
  year?: number;
  genre?: string;
  format?: string;
  search?: string;
  startPage?: number;
  /** How many pages of 50 (AniList stops at page 100). */
  pages?: number;
}

async function discover(ctx: JobContext<DiscoverPayload>) {
  const p = ctx.payload;
  if (!DISCOVERY_KINDS.includes(p.kind)) throw new NonRetryableJobError(`Unknown discovery list ${p.kind}`);
  const start = Math.max(1, p.startPage ?? 1);
  const last = Math.min(ANILIST_MAX_PAGE, start + Math.max(1, p.pages ?? 1) - 1);
  const filter: PageFilter = { kind: p.kind, season: p.season, year: p.year, genre: p.genre, format: p.format, search: p.search, includeAdult: env.catalog.includeAdult };
  const tally = { ...emptyTally(), ...((ctx.checkpoint?.tally as Tally | undefined) ?? {}) };
  return recorded(
    `ANILIST_DISCOVER_${p.kind}`,
    ctx,
    async (t) => {
      let page = (ctx.checkpoint?.page as number | undefined) ?? start;
      let hasMore = true;
      await ctx.progress({ current: page - start, total: last - start + 1, message: `${p.kind} page ${page}` });
      for (; page <= last && hasMore; page++) {
        const r = await fetchAniListPage(filter, page, { signal: ctx.signal });
        t.requests++;
        await importPage(r.media, t, ctx.signal);
        hasMore = r.hasNextPage;
        await ctx.saveCheckpoint({ page: page + 1, tally: t });
        await ctx.progress({ current: page - start + 1, message: `${p.kind} page ${page}: ${t.discovered} titles, ${t.created} new` });
      }
      return { kind: p.kind, lastPage: page - 1, hasMore };
    },
    tally,
  );
}

// ── catalog.crawl ──────────────────────────────────────────────────────

export interface CrawlPayload {
  fromYear?: number;
  toYear?: number;
}

/** Walks every start-date window; resumes from the checkpoint after a retry or restart. */
async function crawl(ctx: JobContext<CrawlPayload>) {
  const thisYear = new Date().getUTCFullYear();
  const cp = ctx.checkpoint as { queue?: CrawlPartition[]; page?: number; tally?: Tally; done?: number } | null;
  const queue: CrawlPartition[] = cp?.queue ?? crawlPartitions(ctx.payload.fromYear ?? 1960, ctx.payload.toYear ?? thisYear + 2);
  let page = cp?.page ?? 1;
  let done = cp?.done ?? 0;
  const tally = { ...emptyTally(), ...(cp?.tally ?? {}) };
  return recorded(
    'ANILIST_FULL_CRAWL',
    ctx,
    async (t) => {
      while (queue.length) {
        const part = queue[0]!;
        const filter: PageFilter = { startAfter: part.startAfter, startBefore: part.startBefore, status: part.status, format: part.format, includeAdult: env.catalog.includeAdult, sort: 'ID' };
        const r = await fetchAniListPage(filter, page, { signal: ctx.signal });
        t.requests++;
        await importPage(r.media, t, ctx.signal);
        if (r.hasNextPage && page >= ANILIST_MAX_PAGE) {
          // Deeper than AniList lets one query go: split this window and redo it.
          const parts = splitPartition(part);
          log.info('Crawl window too deep, splitting', { window: part.label, into: parts.length });
          queue.shift();
          if (parts.length) queue.unshift(...parts);
          page = 1;
        } else if (r.hasNextPage) page++;
        else {
          queue.shift();
          done++;
          page = 1;
        }
        await ctx.saveCheckpoint({ queue, page, tally: t, done });
        await ctx.progress({ current: done, total: done + queue.length, message: `${part.label} p${page}: ${t.discovered} titles (${t.created} new)` });
      }
      return { windows: done };
    },
    tally,
  );
}

// ── catalog.refresh ────────────────────────────────────────────────────

export interface RefreshPayload {
  /** Titles to refresh this run (oldest sync first). */
  limit?: number;
  /** Refresh only titles not synced for this long. */
  olderThanHours?: number;
}

async function refresh(ctx: JobContext<RefreshPayload>) {
  const src = await aniListSourceId();
  const limit = Math.min(ctx.payload.limit ?? 500, 20_000);
  const cutoff = new Date(Date.now() - (ctx.payload.olderThanHours ?? 24) * 3600_000);
  const stale = await ExternalContentId.find({ source_id: src, content_type: 'ANIME', $or: [{ last_synced_at: null }, { last_synced_at: { $lt: cutoff } }] }, { external_id: 1 })
    .sort({ last_synced_at: 1 })
    .limit(limit)
    .lean();
  const ids = stale.map((s) => Number(s.external_id)).filter(Number.isFinite);
  return recorded(
    'ANILIST_REFRESH',
    ctx,
    async (t) => {
      await ctx.progress({ current: 0, total: ids.length, message: `${ids.length} titles to refresh` });
      for (let i = 0; i < ids.length; i += 50) {
        const batch = ids.slice(i, i + 50);
        const r = await fetchAniListPage({ ids: batch, includeAdult: true, sort: 'ID' }, 1, { signal: ctx.signal });
        t.requests++;
        await importPage(r.media, t, ctx.signal);
        // Titles AniList no longer returns (deleted/merged) still get a timestamp so they don't block the queue.
        await ExternalContentId.updateMany({ source_id: src, content_type: 'ANIME', external_id: { $in: batch.map(String) } }, { last_synced_at: new Date() });
        await ctx.progress({ current: Math.min(ids.length, i + 50), message: `${t.updated} refreshed` });
      }
      return { requested: ids.length };
    },
    emptyTally(),
  );
}

// ── catalog.airing ─────────────────────────────────────────────────────

export interface AiringPayload {
  hours?: number;
}

/** Episodes that aired in the last N hours: new episode records, new titles. */
async function airing(ctx: JobContext<AiringPayload>) {
  const to = new Date();
  const from = new Date(to.getTime() - (ctx.payload.hours ?? 48) * 3600_000);
  return recorded(
    'ANILIST_AIRING',
    ctx,
    async (t) => {
      const seen = new Set<number>();
      let aired = 0;
      for (let page = 1; page <= ANILIST_MAX_PAGE; page++) {
        const r = await fetchAiringSchedule(from, to, page, ctx.signal);
        t.requests++;
        aired += r.items.length;
        const media = r.items.map((i) => i.media).filter((m): m is AniMedia => !!m && !seen.has(m.id));
        for (const m of media) {
          seen.add(m.id);
          // The schedule entry is newer than nextAiringEpisode can be for a just-aired episode.
          const latest = Math.max(...r.items.filter((i) => i.media?.id === m.id).map((i) => i.episode));
          if (!m.nextAiringEpisode || m.nextAiringEpisode.episode <= latest) m.nextAiringEpisode = { episode: latest + 1, airingAt: m.nextAiringEpisode?.airingAt ?? 0 };
        }
        await importPage(media, t, ctx.signal);
        await ctx.progress({ current: page, message: `${aired} episodes aired, ${t.episodesCreated} new episode records, ${t.created} new titles` });
        if (!r.hasNextPage) break;
      }
      return { airedEpisodes: aired, from: from.toISOString(), to: to.toISOString() };
    },
    emptyTally(),
  );
}

// ── catalog.audit / reports ────────────────────────────────────────────

/** Episode ids that have a playable video (AVAILABLE asset from an active provider). */
export async function readyEpisodeIds(episodeIds?: string[]): Promise<Set<string>> {
  const providers = (await ContentProvider.find({ is_active: true }, { _id: 1 }).lean()).map((p) => p._id);
  // Embeds and fresh links stay UNKNOWN until (or unless) something checks them, and they play:
  // only a video file that was checked and found missing does not count. Embeds are never checked.
  const filter: Record<string, unknown> = { is_active: true, provider_id: { $in: providers }, $or: [{ protocol: 'EMBED' }, { availability: { $ne: 'UNAVAILABLE' } }] };
  if (episodeIds) filter.episode_id = { $in: episodeIds };
  return new Set((await StreamingAsset.distinct('episode_id', filter)) as string[]);
}

export async function catalogueCounts() {
  const src = await aniListSourceId();
  const [anime, published, seasons, episodes, fromAniList, ready, lastWeek] = await Promise.all([
    Anime.estimatedDocumentCount(),
    Anime.countDocuments({ is_published: true }),
    (await import('../../Anime_Services/Models')).AnimeSeason.estimatedDocumentCount(),
    AnimeEpisode.estimatedDocumentCount(),
    ExternalContentId.countDocuments({ source_id: src, content_type: 'ANIME' }),
    readyEpisodeIds(),
    Anime.countDocuments({ created_at: { $gte: new Date(Date.now() - 7 * 86400_000) } }),
  ]);
  return { anime, published, seasons, episodes, fromAniList, episodesReady: ready.size, episodesMissingVideo: Math.max(0, episodes - ready.size), discoveredLast7Days: lastWeek };
}

/** Titles with the most episodes waiting for video. */
export async function missingVideoReport(q: { page: number; limit: number; search?: string; onlyPartial?: boolean }) {
  const ready = [...(await readyEpisodeIds())];
  const match: Record<string, unknown> = {};
  if (q.search) {
    const ids = (await Anime.find({ $text: { $search: q.search } }, { _id: 1 }).limit(200).lean()).map((a) => a._id);
    match.anime_id = { $in: ids };
  }
  const pipeline: object[] = [
    { $match: match },
    { $group: { _id: '$anime_id', total: { $sum: 1 }, ready: { $sum: { $cond: [{ $in: ['$_id', ready] }, 1, 0] } }, missing: { $push: { $cond: [{ $in: ['$_id', ready] }, '$$REMOVE', '$episode_number'] } } } },
    { $addFields: { missingCount: { $subtract: ['$total', '$ready'] } } },
    { $match: { missingCount: { $gt: 0 }, ...(q.onlyPartial ? { ready: { $gt: 0 } } : {}) } },
    { $sort: { ready: -1, missingCount: -1, _id: 1 } },
    { $facet: { items: [{ $skip: (q.page - 1) * q.limit }, { $limit: q.limit }], total: [{ $count: 'n' }] } },
  ];
  const [r] = await AnimeEpisode.aggregate<{ items: { _id: string; total: number; ready: number; missingCount: number; missing: number[] }[]; total: { n: number }[] }>(pipeline as never);
  const anime = new Map((await Anime.find({ _id: { $in: r!.items.map((i) => i._id) } }, { title: 1, format: 1, season_year: 1, status: 1 }).lean()).map((a) => [a._id, a]));
  return {
    items: r!.items.map((i) => ({
      animeId: i._id,
      title: anime.get(i._id)?.title ?? '?',
      format: anime.get(i._id)?.format ?? null,
      seasonYear: anime.get(i._id)?.season_year ?? null,
      status: anime.get(i._id)?.status ?? null,
      episodes: i.total,
      ready: i.ready,
      missing: i.missingCount,
      missingNumbers: compactRanges(i.missing.sort((a, b) => a - b)),
    })),
    total: r!.total[0]?.n ?? 0,
    page: q.page,
    limit: q.limit,
  };
}

/** [1,2,3,5,7,8] → "1-3, 5, 7-8" */
export function compactRanges(nums: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < nums.length; i++) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j]! + 1) j++;
    out.push(j > i ? `${nums[i]}-${nums[j]}` : String(nums[i]));
    i = j;
  }
  const s = out.join(', ');
  return s.length > 300 ? s.slice(0, 297) + '…' : s;
}

/** Titles that look like the same show entered twice (same normalised title and year, different records). */
export async function possibleDuplicateTitles(limit = 100) {
  const rows = await Anime.aggregate<{ _id: { key: string; year: number | null }; ids: string[]; titles: string[] }>([
    { $project: { key: { $arrayElemAt: ['$title_keys', 0] }, year: '$season_year', format: 1, title: 1 } },
    { $match: { key: { $type: 'string' } } },
    { $group: { _id: { key: '$key', year: '$year', format: '$format' }, ids: { $push: '$_id' }, titles: { $push: '$title' }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
    { $limit: limit },
  ]);
  const src = await aniListSourceId();
  const out = [];
  for (const r of rows) {
    const maps = await ExternalContentId.find({ source_id: src, internal_content_id: { $in: r.ids } }, { internal_content_id: 1, external_id: 1 }).lean();
    // Two different AniList entries with the same title (remakes, recaps) are not duplicates.
    if (maps.length === r.ids.length && new Set(maps.map((m) => m.external_id)).size === r.ids.length) continue;
    out.push({ title: r.titles[0], seasonYear: r._id.year, animeIds: r.ids, anilistIds: maps.map((m) => m.external_id) });
  }
  return out;
}

async function audit(ctx: JobContext<Record<string, unknown>>) {
  await ctx.progress({ message: 'Counting episodes waiting for video' });
  const counts = await catalogueCounts();
  const duplicates = await possibleDuplicateTitles();
  const top = await missingVideoReport({ page: 1, limit: 20, onlyPartial: true });
  return { ...counts, possibleDuplicates: duplicates.length, duplicateSamples: duplicates.slice(0, 10), partiallyUploaded: top.total, partiallyUploadedSamples: top.items };
}

// ── Sync status for the dashboard ──────────────────────────────────────

export async function syncStatus() {
  const { BackgroundJob } = await import('../../../infrastructure/queue/jobs');
  const src = await aniListSourceId();
  const [recent, errors, running, queued, lastByType] = await Promise.all([
    IntegrationSyncJob.find({ source_id: src }).sort({ created_at: -1 }).limit(20).lean(),
    BackgroundJob.find({ type: { $in: CATALOG_JOB_TYPES }, status: 'FAILED' }).sort({ updated_at: -1 }).limit(10).lean(),
    BackgroundJob.find({ type: { $in: CATALOG_JOB_TYPES }, status: 'RUNNING' }).lean(),
    BackgroundJob.find({ type: { $in: CATALOG_JOB_TYPES }, status: 'QUEUED' }).sort({ run_after: 1 }).limit(20).lean(),
    IntegrationSyncJob.aggregate<{ _id: string; last: Date; status: string; processed: number; failed: number; error: string | null }>([
      { $match: { source_id: src } },
      { $sort: { created_at: -1 } },
      { $group: { _id: '$sync_type', last: { $first: '$created_at' }, status: { $first: '$status' }, processed: { $first: '$records_processed' }, failed: { $first: '$records_failed' }, error: { $first: '$error_message' } } },
      { $sort: { last: -1 } },
    ]),
  ]);
  const newest = await Anime.find({}, { title: 1, format: 1, season_year: 1, status: 1, created_at: 1, is_published: 1 }).sort({ created_at: -1 }).limit(12).lean();
  return {
    scheduleEnabled: schedulerRunning(),
    schedule: SCHEDULE.map((s) => ({ name: s.name, everyMinutes: Math.round(s.everyMs / 60_000), description: s.description, syncType: SYNC_TYPE[s.name] ?? null })),
    lastRuns: lastByType.map((r) => ({ syncType: r._id, at: r.last, status: r.status, processed: r.processed, failed: r.failed, error: r.error })),
    recent: recent.map((r) => ({ id: r._id, syncType: r.sync_type, status: r.status, processed: r.records_processed, failed: r.records_failed, startedAt: r.started_at, completedAt: r.completed_at, error: r.error_message })),
    running: running.map((j) => ({ id: j._id, type: j.type, progress: j.progress, startedAt: j.started_at })),
    queued: queued.map((j) => ({ id: j._id, type: j.type, runAfter: j.run_after })),
    errors: errors.map((j) => ({ id: j._id, type: j.type, error: j.error, at: j.updated_at, attempts: j.attempts })),
    newestTitles: newest.map((a) => ({ id: a._id, title: a.title, format: a.format, seasonYear: a.season_year, status: a.status, discoveredAt: a.created_at, isPublished: a.is_published })),
  };
}

// ── Registration and schedule ──────────────────────────────────────────

const HOUR = 3600_000;
const currentSeason = () => {
  const m = new Date().getUTCMonth();
  return { season: ['WINTER', 'WINTER', 'SPRING', 'SPRING', 'SPRING', 'SUMMER', 'SUMMER', 'SUMMER', 'FALL', 'FALL', 'FALL', 'WINTER'][m]!, year: new Date().getUTCFullYear() + (m === 11 ? 1 : 0) };
};

/** The IntegrationSyncJob.sync_type each scheduled run is recorded under (the audit is not a sync). */
const SYNC_TYPE: Record<string, string> = {
  airing: 'ANILIST_AIRING',
  trending: 'ANILIST_DISCOVER_TRENDING',
  seasonal: 'ANILIST_DISCOVER_SEASONAL',
  upcoming: 'ANILIST_DISCOVER_UPCOMING',
  refresh: 'ANILIST_REFRESH',
  crawl: 'ANILIST_FULL_CRAWL',
  enrich: 'ANILIST_ENRICH',
};

const SCHEDULE: { name: string; everyMs: number; description: string; job: () => [string, Record<string, unknown>] }[] = [
  { name: 'airing', everyMs: HOUR, description: 'New episodes of airing shows and newly released titles', job: () => ['catalog.airing', { hours: 48 }] },
  { name: 'trending', everyMs: 24 * HOUR, description: 'Trending titles (5 pages)', job: () => ['catalog.discover', { kind: 'TRENDING', pages: 5 }] },
  { name: 'seasonal', everyMs: 24 * HOUR, description: 'This season (all pages)', job: () => ['catalog.discover', { kind: 'SEASONAL', ...currentSeason(), pages: 20 }] },
  { name: 'upcoming', everyMs: 24 * HOUR, description: 'Announced titles (5 pages)', job: () => ['catalog.discover', { kind: 'UPCOMING', pages: 5 }] },
  { name: 'refresh', everyMs: 6 * HOUR, description: 'Re-sync the 1000 oldest titles', job: () => ['catalog.refresh', { limit: 1000, olderThanHours: 72 }] },
  { name: 'crawl', everyMs: 7 * 24 * HOUR, description: 'Full AniList catalogue', job: () => ['catalog.crawl', {}] },
  { name: 'enrich', everyMs: 2 * HOUR, description: 'Characters, voice actors and themes of new titles', job: () => ['catalog.enrich', {}] },
  { name: 'audit', everyMs: HOUR, description: 'Episodes missing video, duplicate titles', job: () => ['catalog.audit', {}] },
];

export function registerCatalogJobs() {
  registerJobHandler<DiscoverPayload>('catalog.discover', { run: discover, concurrency: 1 });
  registerJobHandler<CrawlPayload>('catalog.crawl', { run: crawl, concurrency: 1, backoffMs: (n) => Math.min(HOUR, 60_000 * 2 ** n) });
  registerJobHandler<RefreshPayload>('catalog.refresh', { run: refresh, concurrency: 1 });
  registerJobHandler<AiringPayload>('catalog.airing', { run: airing, concurrency: 1 });
  registerJobHandler<EnrichPayload>('catalog.enrich', { run: (ctx) => recorded('ANILIST_ENRICH', ctx, (t) => enrichCatalogue(ctx, t), emptyTally()), concurrency: 1, backoffMs: (n) => Math.min(HOUR, 60_000 * 2 ** n) });
  registerJobHandler('catalog.audit', { run: audit, concurrency: 1 });
}

export function scheduleCatalogJobs() {
  for (const s of SCHEDULE) {
    scheduleRecurring(s.name, s.everyMs, () => {
      const [type, payload] = s.job();
      // A crawl still running from last week keeps going instead of starting over.
      return { type, payload, exclusive: true, maxAttempts: s.name === 'crawl' ? 20 : 3 };
    });
  }
}
