// Catalogue sync + bulk upload pipeline, end to end:
//   AniList discovery/airing/crawl jobs → anime, season and episode records
//   → chunked, resumable admin uploads of real video files (made with ffmpeg)
//   → inspection (checksum, duplicate check, ffprobe) → filename matching
//   → processing (thumbnail, HLS + MP4, embedded and sidecar subtitles)
//   → the episode plays through a real playback session.
// AniList answers come from recorded responses (shape of the live API) so the
// suite is deterministic; the live API is exercised by the acceptance run.
// Requires ffmpeg + ffprobe.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../config/env';
import { AppError } from '../common/errors';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { BackgroundJob, drainJobs, enqueueJob, registerJobHandler, startJobWorker, stopJobWorker, NonRetryableJobError, recoverExpiredLeases } from '../infrastructure/queue/jobs';
import { initIdentity, type ExternalIdentity, type OAuthVerifier } from '../Modules/Identity_Services';
import { initStreaming } from '../Modules/streaming';
import { Anime, AnimeEpisode, AnimeSeason, backfillTitleKeys } from '../Modules/Anime_Services/Models';
import { ExternalContentId } from '../Modules/Integrations_Services/Models';
import { crawlPartitions, setAniListFetch, splitPartition, type AniMedia } from '../Modules/Integrations_Services/Services/anilist';
import { malSourceId } from '../Modules/Integrations_Services/Services/anilist';
import { StreamingAsset, Subtitle } from '../Modules/Content_Access_Services/Models';
import { VideoUpload } from '../Modules/Media_Services/Models';
import { ffmpegAvailable, generateTestSignal } from '../Modules/Media_Services/Services/packager';
import { mediaRoot } from '../Modules/Media_Services/Services/storage';
import { parseUploadPath } from '../Modules/Media_Services/Services/uploads/matcher';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';
process.env.FFMPEG_THREADS ??= '2';

class NoOAuth implements OAuthVerifier {
  async verify(): Promise<ExternalIdentity> {
    throw new AppError('INVALID_TOKEN', 'not used');
  }
}

type Json = Record<string, any>;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let adminToken = '';
let viewer = '';
const mailer = new MemoryMailer();
const work = path.resolve('.test-uploads-src');
const CHUNK = 256 * 1024;

async function api(method: string, p: string, body?: unknown, token = adminToken, headers: Record<string, string> = {}): Promise<{ status: number; body: Json }> {
  const raw = body instanceof Uint8Array;
  const res = await fetch(`${base}/api/v1${p}`, {
    method,
    headers: { ...(raw ? { 'content-type': 'application/octet-stream' } : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

// ── Recorded AniList data (fields as the live API returns them) ─────────

const media = (over: Partial<AniMedia> & { id: number }): AniMedia => ({
  idMal: null,
  title: { romaji: `Title ${over.id}`, english: null, native: null },
  synonyms: [],
  studios: { nodes: [{ name: 'Studio Test' }] },
  format: 'TV',
  status: 'FINISHED',
  season: 'SPRING',
  seasonYear: 2020,
  episodes: 12,
  duration: 24,
  source: 'ORIGINAL',
  isAdult: false,
  countryOfOrigin: 'JP',
  genres: ['Action'],
  averageScore: 70,
  popularity: 1000,
  updatedAt: 1,
  coverImage: { extraLarge: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx${over.id}.jpg`, large: null },
  bannerImage: null,
  siteUrl: `https://anilist.co/anime/${over.id}`,
  startDate: { year: 2020, month: 4, day: 1 },
  endDate: { year: 2020, month: 6, day: 20 },
  description: 'A <i>recorded</i> description.',
  nextAiringEpisode: null,
  streamingEpisodes: [],
  ...over,
});

const BEBOP = media({
  id: 1,
  idMal: 1,
  title: { romaji: 'Cowboy Bebop', english: 'Cowboy Bebop', native: 'カウボーイビバップ' },
  studios: { nodes: [{ name: 'Sunrise' }] },
  seasonYear: 1998,
  episodes: 26,
  genres: ['Action', 'Sci-Fi'],
  averageScore: 86,
  popularity: 400000,
  streamingEpisodes: [{ title: 'Episode 5 - Ballad of Fallen Angels' }, { title: 'Episode 6 - Sympathy for the Devil' }],
});
const FRIEREN = media({
  id: 154587,
  idMal: 52991,
  title: { romaji: 'Sousou no Frieren', english: "Frieren: Beyond Journey's End", native: '葬送のフリーレン' },
  synonyms: ['Frieren at the Funeral'],
  studios: { nodes: [{ name: 'Madhouse' }] },
  season: 'FALL',
  seasonYear: 2023,
  episodes: 28,
  genres: ['Adventure', 'Drama', 'Fantasy'],
});
const FRIEREN2 = media({ id: 182255, idMal: 59978, title: { romaji: 'Sousou no Frieren 2nd Season', english: "Frieren: Beyond Journey's End Season 2", native: null }, status: 'RELEASING', episodes: 10, seasonYear: 2026, nextAiringEpisode: { episode: 4, airingAt: 1_900_000_000 } });
const AIRING = media({ id: 500, idMal: 900, title: { romaji: 'Weekly Show', english: 'Weekly Show', native: null }, status: 'RELEASING', episodes: null, nextAiringEpisode: { episode: 6, airingAt: 1_900_000_000 } });
const NEW_TITLE = media({ id: 777, idMal: 1777, title: { romaji: 'Brand New Show', english: null, native: null }, status: 'RELEASING', episodes: 13, nextAiringEpisode: { episode: 2, airingAt: 1_900_000_000 } });
const MOVIE = media({ id: 6654, idMal: 3101, title: { romaji: 'Namakura Gatana', english: 'The Dull Sword', native: 'なまくら刀' }, format: 'MOVIE', episodes: 1, seasonYear: null, startDate: { year: 1917, month: 6, day: 30 } });

let aniListRequests: { query: string; variables: Json }[] = [];
const recordedPages: Record<string, AniMedia[][]> = {
  TRENDING: [[BEBOP, FRIEREN], [FRIEREN2, AIRING]],
};
function stubAniList() {
  setAniListFetch((async (_url: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Json };
    aniListRequests.push({ query, variables });
    const ok = (data: unknown) => new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } });
    if (query.includes('airingSchedules')) {
      // Weekly Show episode 6 aired (the stored record said 5 had), Brand New Show premiered.
      const aired = { ...AIRING, nextAiringEpisode: { episode: 7, airingAt: 1_900_000_000 } };
      return ok({ Page: { pageInfo: { hasNextPage: false }, airingSchedules: [{ episode: 6, airingAt: 1_800_000_000, media: aired }, { episode: 1, airingAt: 1_800_000_100, media: NEW_TITLE }] } });
    }
    if (query.includes('id_in')) {
      const ids = variables.id_in as number[];
      return ok({ Page: { pageInfo: { hasNextPage: false }, media: [BEBOP, FRIEREN, FRIEREN2, AIRING, NEW_TITLE, MOVIE].filter((m) => ids.includes(m.id)).map((m) => ({ ...m, averageScore: 99 })) } });
    }
    if (query.includes('startDate_greater') || query.includes('startDate_lesser') || variables.status === 'NOT_YET_RELEASED') {
      // Crawl: one page per window; the 1917 movie sits in "before 2024".
      const before = !variables.startDate_greater && variables.startDate_lesser;
      return ok({ Page: { pageInfo: { hasNextPage: false }, media: before ? [MOVIE] : [] } });
    }
    if (query.includes('Page(')) {
      const pages = recordedPages.TRENDING!;
      const page = variables.page as number;
      return ok({ Page: { pageInfo: { hasNextPage: page < pages.length }, media: pages[page - 1] ?? [] } });
    }
    return new Response(JSON.stringify({ errors: [{ message: 'unexpected query', status: 400 }] }), { status: 400 });
  }) as unknown as typeof fetch);
}

// ── Test media ─────────────────────────────────────────────────────────

async function ffmpeg(args: string[]) {
  const p = Bun.spawn([process.env.FFMPEG_PATH || 'ffmpeg', '-y', '-v', 'error', ...args], { stdout: 'pipe', stderr: 'pipe' });
  const code = await p.exited;
  if (code !== 0) throw new Error(await new Response(p.stderr).text());
}

/** MKV: 1280x720 H.264, Japanese + Arabic audio, an embedded English SRT track. */
async function makeEpisodeMkv(file: string, hue: number, seconds = 8) {
  const mp4 = file + '.src.mp4';
  await generateTestSignal(mp4, { seconds, hue, audioLanguages: ['ja', 'ar'] });
  const srt = file + '.en.srt';
  await writeFile(srt, '1\n00:00:00,500 --> 00:00:03,000\nEmbedded English line\n\n2\n00:00:03,500 --> 00:00:06,000\nSecond line\n');
  await ffmpeg(['-i', mp4, '-i', srt, '-map', '0', '-map', '1', '-c', 'copy', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng', file]);
  await rm(mp4, { force: true });
  await rm(srt, { force: true });
  return file;
}

/** Uploads a file through the chunk API. `skip` leaves chunks out (simulates an interrupted upload). */
async function uploadFile(file: string, relativePath: string, opts: { skip?: number[]; batchId?: string; complete?: boolean } = {}) {
  const bytes = new Uint8Array(await readFile(file));
  const info = await stat(file);
  const created = await api('POST', '/admin/import/uploads', { fileName: path.basename(relativePath), relativePath, sizeBytes: bytes.length, lastModified: Math.floor(info.mtimeMs), batchId: opts.batchId });
  expect([200, 201]).toContain(created.status);
  const u = created.body.upload;
  const order = [...Array(u.totalChunks).keys()].reverse(); // out of order on purpose
  for (const i of order) {
    if (opts.skip?.includes(i) || u.receivedChunks.includes(i)) continue;
    const chunk = bytes.subarray(i * u.chunkSize, Math.min(bytes.length, (i + 1) * u.chunkSize));
    const r = await api('PUT', `/admin/import/uploads/${u.id}/chunks/${i}`, chunk, adminToken, { 'x-chunk-sha256': createHash('sha256').update(chunk).digest('hex') });
    expect(r.status).toBe(200);
  }
  if (opts.complete === false) return created.body;
  const done = await api('POST', `/admin/import/uploads/${u.id}/complete`);
  return { ...created.body, complete: done };
}

const upload = async (id: string) => (await api('GET', `/admin/import/uploads/${id}`)).body;

beforeAll(async () => {
  if (!(await ffmpegAvailable())) throw new Error('ffmpeg/ffprobe are required for the upload tests');
  await rm(mediaRoot(), { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  (env.uploads as { chunkBytes: number }).chunkBytes = CHUNK;
  (env.streaming as { defaultCountry: string }).defaultCountry = 'EG';
  // Small WiredTiger cache: this suite also runs ffmpeg, and dev machines can be short of memory.
  mongo = await MongoMemoryServer.create({ instance: { args: ['--wiredTigerCacheSizeGB', '0.25'] } });
  await connectMongo(mongo.getUri('mangawy_uploads_test'));
  await initIdentity();
  await initStreaming();
  stubAniList();
  const app = createApp({ mailer, oauth: new NoOAuth() });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  const step1 = await api('POST', '/admin/auth/login', { email: 'mangawyplatform@gmail.com', password: 'Owner-pass-12345' }, '');
  const step2 = await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code: mailer.last('ADMIN_LOGIN')!.code }, '');
  adminToken = step2.body.accessToken;
  const reg = await api('POST', '/auth/register', { username: 'viewer_two', email: 'viewer2@example.com', password: 'correct-horse-2' }, '');
  viewer = reg.body.accessToken;
  expect(adminToken).toBeString();
  startJobWorker({ concurrency: 3 });
}, 240_000);

afterAll(async () => {
  setAniListFetch(null);
  await stopJobWorker();
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
  await rm(mediaRoot(), { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
}, 120_000);

// ── Jobs ───────────────────────────────────────────────────────────────

describe('background jobs', () => {
  test('retries with backoff, stops on non-retryable errors, dedupes, cancels, recovers lost leases', async () => {
    let calls = 0;
    registerJobHandler<{ failTimes: number }>('test.flaky', {
      backoffMs: () => 50,
      async run(ctx) {
        calls++;
        await ctx.progress({ current: ctx.attempt, total: 3, message: `attempt ${ctx.attempt}` });
        if (ctx.attempt <= ctx.payload.failTimes) throw new Error(`boom ${ctx.attempt}`);
        return { attempt: ctx.attempt };
      },
    });
    registerJobHandler('test.fatal', {
      async run() {
        throw new NonRetryableJobError('bad input');
      },
    });
    const ok = await enqueueJob('test.flaky', { failTimes: 2 }, { maxAttempts: 3 });
    const dup = await enqueueJob('test.flaky', { failTimes: 0 }, { dedupeKey: 'same' });
    const again = await enqueueJob('test.flaky', { failTimes: 0 }, { dedupeKey: 'same' });
    expect(again.created).toBe(false);
    expect(again.job._id).toBe(dup.job._id);
    const fatal = await enqueueJob('test.fatal', {});
    const late = await enqueueJob('test.flaky', { failTimes: 0 }, { runAfter: new Date(Date.now() + 3600_000) });
    await drainJobs(30_000);
    const done = await BackgroundJob.findById(ok.job._id).lean();
    expect(done).toMatchObject({ status: 'COMPLETED', attempts: 3, result: { attempt: 3 }, active_key: null });
    expect((await BackgroundJob.findById(fatal.job._id).lean())).toMatchObject({ status: 'FAILED', attempts: 1, error: 'bad input' });
    expect((await BackgroundJob.findById(dup.job._id).lean())!.status).toBe('COMPLETED');
    // Same dedupe key can be used again once the first job finished.
    expect((await enqueueJob('test.flaky', { failTimes: 0 }, { dedupeKey: 'same' })).created).toBe(true);
    // Cancel a queued job; retry a failed one.
    expect((await api('POST', `/admin/import/jobs/${late.job._id}/cancel`)).body.status).toBe('CANCELLED');
    const retried = await api('POST', `/admin/import/jobs/${fatal.job._id}/retry`);
    expect(retried.body.status).toBe('QUEUED');
    // A job whose worker died (lease expired) goes back to the queue.
    const orphan = await BackgroundJob.create({ type: 'test.flaky', status: 'RUNNING', payload: { failTimes: 0 }, locked_by: 'dead-worker', lease_until: new Date(Date.now() - 1000), attempts: 1 });
    expect(await recoverExpiredLeases()).toBeGreaterThanOrEqual(1);
    await drainJobs(30_000);
    expect((await BackgroundJob.findById(orphan._id).lean())!.status).toBe('COMPLETED');
    expect(calls).toBeGreaterThanOrEqual(6);
    const list = await api('GET', '/admin/import/jobs?type=test.flaky');
    expect(list.body.total).toBeGreaterThanOrEqual(4);
  }, 60_000);
});

// ── Catalogue sync ─────────────────────────────────────────────────────

describe('catalogue sync from AniList', () => {
  test('discovery pages create titles, seasons and episode records; re-sync does not duplicate', async () => {
    // A title someone added earlier through MyAnimeList: AniList's Frieren must merge into it.
    const manual = await Anime.create({ title: 'Frieren (manual entry)', format: 'TV', status: 'FINISHED', is_published: false });
    await ExternalContentId.create({ source_id: await malSourceId(), content_type: 'ANIME', internal_content_id: manual._id, external_id: '52991' });

    const run = await api('POST', '/admin/import/sync', { type: 'discover', kind: 'TRENDING', pages: 5 });
    expect(run.status).toBe(202);
    await drainJobs(60_000);
    const job = await BackgroundJob.findById(run.body.job._id).lean();
    expect(job!.status).toBe('COMPLETED');
    // Two recorded pages; the job stopped when AniList said there were no more.
    expect(job!.result).toMatchObject({ discovered: 4, created: 3, updated: 1, duplicatesMerged: 1, requests: 2, hasMore: false });
    expect(aniListRequests.filter((r) => r.query.includes('TRENDING_DESC'))).toHaveLength(2);

    const bebop = await Anime.findOne({ title: 'Cowboy Bebop' }).lean();
    expect(bebop).toMatchObject({ is_published: true, studios: ['Sunrise'], season_year: 1998, episode_count: 26 });
    expect(bebop!.title_keys).toEqual(expect.arrayContaining(['cowboy bebop', 'カウボーイビバップ']));
    expect(await AnimeSeason.countDocuments({ anime_id: bebop!._id })).toBe(1);
    expect(await AnimeEpisode.countDocuments({ anime_id: bebop!._id, is_published: true })).toBe(26);
    expect((await AnimeEpisode.findOne({ anime_id: bebop!._id, episode_number: 5 }).lean())!.title).toBe('Ballad of Fallen Angels');

    // Frieren merged into the manual record (no second title), and got AniList's data.
    expect(await Anime.countDocuments({ title_keys: 'sousou no frieren' })).toBe(1);
    const frieren = await Anime.findById(manual._id).lean();
    expect(frieren).toMatchObject({ title: "Frieren: Beyond Journey's End", studios: ['Madhouse'] });
    expect(frieren!.alternative_titles).toContain('Frieren at the Funeral');
    expect(await AnimeEpisode.countDocuments({ anime_id: manual._id })).toBe(28);

    // Airing show with no total yet: episodes that aired so far (next is 6 → 1..5).
    const weekly = await Anime.findOne({ title: 'Weekly Show' }).lean();
    expect(await AnimeEpisode.countDocuments({ anime_id: weekly!._id })).toBe(5);
    expect(weekly!.next_episode_number).toBe(6);

    // Running it again only updates.
    const before = await AnimeEpisode.estimatedDocumentCount();
    await api('POST', '/admin/import/sync', { type: 'discover', kind: 'TRENDING', pages: 2 });
    await drainJobs(60_000);
    expect(await Anime.countDocuments({ title: 'Cowboy Bebop' })).toBe(1);
    expect(await AnimeEpisode.estimatedDocumentCount()).toBe(before);
  }, 60_000);

  test('airing sync adds new episode records and newly released titles; refresh re-syncs in batches', async () => {
    await api('POST', '/admin/import/sync', { type: 'airing', hours: 48 });
    await drainJobs(60_000);
    const weekly = await Anime.findOne({ title: 'Weekly Show' }).lean();
    expect(await AnimeEpisode.countDocuments({ anime_id: weekly!._id })).toBe(6);
    const fresh = await Anime.findOne({ title: 'Brand New Show' }).lean();
    expect(fresh).not.toBeNull();
    expect(await AnimeEpisode.countDocuments({ anime_id: fresh!._id })).toBe(13);

    aniListRequests = [];
    await api('POST', '/admin/import/sync', { type: 'refresh', limit: 100, olderThanHours: 0 });
    await drainJobs(60_000);
    expect(aniListRequests).toHaveLength(1); // 5 titles in one id_in batch
    expect((await Anime.findOne({ title: 'Cowboy Bebop' }).lean())!.average_score).toBe(9.9);
  }, 60_000);

  test('full crawl walks start-date windows and records the run', async () => {
    const parts = crawlPartitions(2024, 2024);
    expect(parts.map((p) => p.label)).toEqual(['before 2024', '2024', 'after 2024', 'announced, no date']);
    const months = splitPartition(parts[1]!);
    expect(months).toHaveLength(13);
    expect(months[0]).toMatchObject({ startAfter: 20231231, startBefore: 20240199 });
    expect(months[11]!.startBefore).toBe(20250000);
    expect(splitPartition({ label: 'x', startAfter: 20240101, startBefore: 20240199 })).toHaveLength(7); // by format

    const run = await api('POST', '/admin/import/sync', { type: 'crawl', fromYear: 2024, toYear: 2024 });
    await drainJobs(60_000);
    const job = await BackgroundJob.findById(run.body.job._id).lean();
    expect(job).toMatchObject({ status: 'COMPLETED', result: { windows: 4, created: 1 } });
    expect(await Anime.findOne({ title: 'The Dull Sword' }).lean()).toMatchObject({ format: 'MOVIE', episode_count: 1 });
    const status = await api('GET', '/admin/import/sync');
    expect(status.body.lastRuns.map((r: Json) => r.syncType)).toEqual(expect.arrayContaining(['ANILIST_FULL_CRAWL', 'ANILIST_REFRESH', 'ANILIST_AIRING', 'ANILIST_DISCOVER_TRENDING']));
    expect(status.body.newestTitles.length).toBeGreaterThan(0);
    expect(status.body.schedule.map((s: Json) => s.name)).toContain('crawl');
  }, 60_000);

  test('titles saved before title keys existed get them at start-up', async () => {
    const id = crypto.randomUUID();
    const now = new Date();
    await Anime.collection.insertOne({ _id: id as never, title: 'Legacy Söngbird', original_title: null, alternative_titles: ['Old Bird'], slug: `legacy-${id}`, format: 'TV', status: 'FINISHED', is_published: false, created_at: now, updated_at: now });
    await Anime.collection.insertOne({ _id: `${id}-x` as never, title: '★☆★', slug: `legacy-${id}-x`, format: 'TV', status: 'FINISHED', is_published: false, created_at: now, updated_at: now, title_keys: [] });
    expect(await backfillTitleKeys()).toBe(2);
    expect((await Anime.findById(id).lean())!.title_keys.sort()).toEqual(['legacy songbird', 'old bird']);
    expect(await backfillTitleKeys()).toBe(0);
    await Anime.deleteMany({ _id: { $in: [id, `${id}-x`] } });
  });

  test('missing-video report and overview counts', async () => {
    const ov = await api('GET', '/admin/import/overview');
    expect(ov.status).toBe(200);
    expect(ov.body.catalogue).toMatchObject({ anime: 6, fromAniList: 6, episodesReady: 0 });
    expect(ov.body.catalogue.episodes).toBe(26 + 28 + 10 + 6 + 13 + 1); // season 2 lists all 10 announced episodes
    expect(ov.body.catalogue.episodesMissingVideo).toBe(ov.body.catalogue.episodes);
    const missing = await api('GET', '/admin/import/missing?limit=10');
    expect(missing.body.total).toBe(6);
    const bebop = missing.body.items.find((i: Json) => i.title === 'Cowboy Bebop');
    expect(bebop).toMatchObject({ episodes: 26, ready: 0, missing: 26, missingNumbers: '1-26' });
    // Viewers cannot see any of this.
    expect((await api('GET', '/admin/import/overview', undefined, viewer)).status).toBe(403);
  });
});

// ── Uploads ────────────────────────────────────────────────────────────

describe('bulk uploads', () => {
  test('file names map to the right titles and episodes', async () => {
    expect(parseUploadPath('[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv')).toMatchObject({ title: 'Sousou no Frieren', episode: 5, resolution: '1080p', group: 'SubsPlease' });
    expect(parseUploadPath('Frieren.Beyond.Journeys.End.S01E05.1080p.WEB.H264-GRP.mkv')).toMatchObject({ title: 'Frieren Beyond Journeys End', season: 1, episode: 5 });
    expect(parseUploadPath('Frieren/Season 2/03.mkv')).toMatchObject({ title: 'Frieren', season: 2, episode: 3 });
    expect(parseUploadPath('Hunter x Hunter (2011) - 148 [BD].mkv')).toMatchObject({ title: 'Hunter x Hunter', year: 2011, episode: 148 });
    expect(parseUploadPath('Made in Abyss OVA 2.mkv')).toMatchObject({ special: 'OVA', episode: 2 });

    const { matchUploadPath } = await import('../Modules/Media_Services/Services/uploads/matcher');
    const romaji = await matchUploadPath('[Group] Sousou no Frieren - 07 [1080p].mkv');
    expect(romaji).toMatchObject({ status: 'AUTO', episode_number: 7 });
    const english = await matchUploadPath('Frieren.Beyond.Journeys.End.S01E07.1080p.mkv');
    expect(english.anime_id).toBe(romaji.anime_id);
    // Season 2 is its own AniList entry: "Frieren/Season 2/03.mkv" goes to it, not to season 1.
    const s2 = await matchUploadPath("Frieren Beyond Journey's End/Season 2/03.mkv");
    expect(s2.candidates[0]!.title).toBe("Frieren: Beyond Journey's End Season 2");
    expect(s2.status).toBe('AUTO');
    const movie = await matchUploadPath('The Dull Sword (1917) Movie.mp4');
    expect(movie).toMatchObject({ status: 'AUTO', episode_number: 1 });
    const unknown = await matchUploadPath('Totally Unknown Show - 03.mp4');
    expect(unknown).toMatchObject({ status: 'UNMATCHED', anime_id: null });
    expect(unknown.reasons).toContain('TITLE_NOT_IN_CATALOGUE');
    const outOfRange = await matchUploadPath('Cowboy Bebop - 40.mkv');
    expect(outOfRange.status).toBe('SUGGESTED');
    expect(outOfRange.reasons).toContain('EPISODE_NOT_IN_CATALOGUE');
  });

  let ep5Upload = '';
  let ep5File = '';
  const batch = crypto.randomUUID();

  test('resumable chunked upload → inspection → processing → playable episode', async () => {
    ep5File = await makeEpisodeMkv(path.join(work, 'bebop05.mkv'), 0);
    const size = (await stat(ep5File)).size;
    expect(size).toBeGreaterThan(CHUNK * 2);
    const rel = 'Cowboy Bebop/Cowboy Bebop - 05 [1080p].mkv';
    // First attempt: one chunk never arrives (tab closed).
    const first = await uploadFile(ep5File, rel, { skip: [1], batchId: batch, complete: false });
    ep5Upload = first.upload.id;
    expect(first.upload.match).toMatchObject({ status: 'AUTO', episodeNumber: 5 });
    expect(first.upload.episodeTitle).toBe('Ballad of Fallen Angels');
    const early = await api('POST', `/admin/import/uploads/${ep5Upload}/complete`);
    expect(early.status).toBe(409);
    expect(early.body.error.details.missing).toEqual([1]);
    // Bad chunks are refused.
    expect((await api('PUT', `/admin/import/uploads/${ep5Upload}/chunks/1`, new Uint8Array(10))).status).toBe(400);
    expect((await api('PUT', `/admin/import/uploads/${ep5Upload}/chunks/1`, new Uint8Array(CHUNK), adminToken, { 'x-chunk-sha256': '0'.repeat(64) })).status).toBe(400);
    // Dropping the same file again resumes: only chunk 1 is sent.
    const resumed = await uploadFile(ep5File, rel, { batchId: batch });
    expect(resumed.resumed).toBe(true);
    expect(resumed.upload.id).toBe(ep5Upload);
    expect(resumed.upload.receivedChunks).not.toContain(1);
    expect(resumed.complete.status).toBe(200);
    // Sidecar Arabic subtitles dropped with the video.
    const srt = new TextEncoder().encode('1\n00:00:01,000 --> 00:00:04,000\nسطر عربي\n');
    const side = await api('POST', `/admin/import/uploads/${ep5Upload}/subtitles?filename=${encodeURIComponent('Cowboy Bebop - 05.ar.srt')}&default=true`, srt);
    expect(side.status).toBe(200);
    expect(side.body.sidecarSubtitles).toEqual([{ language: 'ar', filename: 'Cowboy Bebop - 05.ar.srt', isDefault: true }]);

    // Before processing finishes the episode is listed but has no video.
    const animeId = first.upload.match.animeId;
    const listedBefore = await api('GET', `/catalog/anime/${animeId}/episodes`, undefined, viewer);
    expect(listedBefore.body.items.find((e: Json) => e.number === 5).hasVideo).toBe(false);

    await drainJobs(180_000);
    const done = await upload(ep5Upload);
    expect(done.status).toBe('READY');
    expect(done.stagesDone).toEqual(expect.arrayContaining(['inspect', 'thumbnail', 'package', 'subtitles', 'publish']));
    expect(done.sha256).toBe(createHash('sha256').update(await readFile(ep5File)).digest('hex'));
    expect(done.probe).toMatchObject({ width: 1280, height: 720, video_codec: 'h264' });
    expect(done.probe.audio.map((a: Json) => a.language)).toEqual(['ja', 'ar']);
    expect(done.probe.subtitles[0]).toMatchObject({ codec: 'subrip', language: 'en', isText: true });
    expect(done.subtitleLanguages.sort()).toEqual(['ar', 'en']);
    // The temp file is gone; the packages are in storage.
    expect(await stat(path.join(mediaRoot(), '_uploads', `${ep5Upload}.part`)).catch(() => null)).toBeNull();
    const assets = await StreamingAsset.find({ episode_id: done.match.episodeId }).lean();
    expect(assets.map((a) => a.protocol).sort()).toEqual(['HLS', 'MP4']);
    expect(assets.every((a) => a.availability === 'AVAILABLE')).toBe(true);
    expect(assets.find((a) => a.protocol === 'HLS')!.qualities.map((q) => q.height).sort()).toEqual([360, 720]);
    expect((await Subtitle.find({ episode_id: done.match.episodeId }).lean()).map((s) => s.language_code).sort()).toEqual(['ar', 'en']);

    // Processed, but streaming rights for uploads are not confirmed yet: not available to viewers.
    const listedNoRights = await api('GET', `/catalog/anime/${animeId}/episodes`, undefined, viewer);
    expect(listedNoRights.body.items.find((e: Json) => e.number === 5).hasVideo).toBe(false);
    const rights = await api('POST', '/admin/import/rights', { reference: 'MANGAWY-OWN-UPLOADS-TEST', territories: ['WW'], expiresAt: new Date(Date.now() + 365 * 86400_000).toISOString() });
    expect(rights.status).toBe(200);
    expect(rights.body.rights).toMatchObject({ active: true, agreement: { reference: 'MANGAWY-OWN-UPLOADS-TEST' } });

    const listed = await api('GET', `/catalog/anime/${animeId}/episodes`, undefined, viewer);
    const e5 = listed.body.items.find((e: Json) => e.number === 5);
    expect(e5).toMatchObject({ hasVideo: true, title: 'Ballad of Fallen Angels' });
    expect(e5.audioLanguages.sort()).toEqual(['ar', 'ja']);
    expect(listed.body.items.find((e: Json) => e.number === 6).hasVideo).toBe(false);
    // Thumbnail is a real JPEG.
    const thumb = await fetch(e5.thumbnailUrl);
    expect(thumb.headers.get('content-type')).toBe('image/jpeg');
    expect((await thumb.arrayBuffer()).byteLength).toBeGreaterThan(1000);

    // A viewer plays it: session → HLS master → variant → init → segment, plus subtitles.
    const session = await api('POST', '/stream/sessions', { episodeId: e5.id }, viewer, { 'cf-ipcountry': 'EG' });
    expect(session.status).toBe(201);
    expect(session.body.source.protocol).toBe('HLS');
    const master = await fetch(session.body.source.url).then((r) => r.text());
    expect(master).toContain('#EXT-X-STREAM-INF');
    const variant = master.split('\n').find((l) => l.endsWith('.m3u8') && !l.startsWith('#'))!;
    const variantUrl = new URL(variant, session.body.source.url).toString();
    const playlist = await fetch(variantUrl).then((r) => r.text());
    const seg = playlist.split('\n').find((l) => l.endsWith('.m4s'))!;
    const segRes = await fetch(new URL(seg, variantUrl));
    expect(segRes.status).toBe(200);
    expect((await segRes.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    expect(session.body.subtitles.map((s: Json) => s.language).sort()).toEqual(['ar', 'en']);
    const arVtt = await fetch(session.body.subtitles.find((s: Json) => s.language === 'ar').url).then((r) => r.text());
    expect(arVtt).toContain('سطر عربي');

    // A subtitle added after the episode went live is attached at once.
    const fr = Buffer.from('1\n00:00:01,000 --> 00:00:03,000\nLigne française\n', 'utf8');
    const late = await api('POST', `/admin/import/uploads/${ep5Upload}/subtitles?filename=${encodeURIComponent('Cowboy Bebop - 05.fr.srt')}`, fr);
    expect(late.status).toBe(200);
    expect(late.body.subtitleLanguages.sort()).toEqual(['ar', 'en', 'fr']);
    const again = await api('POST', '/stream/sessions', { episodeId: e5.id }, viewer, { 'cf-ipcountry': 'EG' });
    const frVtt = await fetch(again.body.subtitles.find((s: Json) => s.language === 'fr').url).then((r) => r.text());
    expect(frVtt).toContain('Ligne française');

    const ov = await api('GET', '/admin/import/overview');
    expect(ov.body.catalogue.episodesReady).toBe(1);
    expect(ov.body.uploads.ready).toBe(1);
    const states = await api('GET', `/admin/import/anime/${animeId}/episodes`);
    expect(states.body.episodes.find((e: Json) => e.number === 5).state).toBe('READY');
    expect(Math.abs(states.body.episodes.find((e: Json) => e.number === 5).durationSeconds - done.probe.duration_seconds)).toBeLessThan(1);
    expect(states.body.episodes.find((e: Json) => e.number === 6).state).toBe('MISSING_VIDEO');
  }, 240_000);

  test('duplicates, episodes that already have video, unmatched files and manual assignment', async () => {
    // Same bytes under another name: detected by checksum, not processed again.
    const dup = await uploadFile(ep5File, 'Copies/bebop copy.mkv', { batchId: batch });
    await drainJobs(60_000);
    expect(await upload(dup.upload.id)).toMatchObject({ status: 'DUPLICATE', duplicateOf: ep5Upload });

    // A different file for episode 5 waits for a decision instead of replacing the video.
    const other = await makeEpisodeMkv(path.join(work, 'bebop05b.mkv'), 120, 6);
    const replace = await uploadFile(other, 'Cowboy Bebop - 05v2.mkv');
    await drainJobs(60_000);
    const waiting = await upload(replace.upload.id);
    expect(waiting.status).toBe('NEEDS_REVIEW');
    expect(waiting.match.reasons).toContain('EPISODE_ALREADY_HAS_VIDEO');

    // A file whose title is not in the catalogue: assigned by hand to episode 6 instead.
    const loose = await makeEpisodeMkv(path.join(work, 'loose.mkv'), 240, 6);
    const un = await uploadFile(loose, 'Downloads/sympathy_final_cut.mkv');
    await drainJobs(60_000);
    const unmatched = await upload(un.upload.id);
    expect(unmatched).toMatchObject({ status: 'NEEDS_REVIEW', match: { status: 'UNMATCHED' } });
    const bebopId = waiting.match.animeId;
    const search = await api('GET', '/admin/import/titles?q=bebop');
    expect(search.body.items[0]).toMatchObject({ id: bebopId, title: 'Cowboy Bebop' });
    const assigned = await api('POST', `/admin/import/uploads/${un.upload.id}/assign`, { animeId: bebopId, episodeNumber: 6 });
    expect(assigned.status).toBe(200);
    expect(assigned.body.match).toMatchObject({ status: 'MANUAL', episodeNumber: 6 });
    // Replacing episode 5 on purpose.
    const confirmed = await api('POST', `/admin/import/uploads/${replace.upload.id}/assign`, { episodeId: waiting.match.episodeId, replaceExisting: true });
    expect(confirmed.body.status).toBe('QUEUED');
    await drainJobs(240_000);
    expect((await upload(un.upload.id)).status).toBe('READY');
    expect((await upload(replace.upload.id)).status).toBe('READY');
    const listed = await api('GET', `/catalog/anime/${bebopId}/episodes`, undefined, viewer);
    expect(listed.body.items.filter((e: Json) => e.hasVideo).map((e: Json) => e.number)).toEqual([5, 6]);
    // Still one HLS + one MP4 asset for episode 5 (replaced in place, not duplicated).
    expect(await StreamingAsset.countDocuments({ episode_id: waiting.match.episodeId })).toBe(2);

    // An episode number the catalogue does not have: refused unless asked to create it.
    const extra = await uploadFile(loose, 'Cowboy Bebop - 27.mkv', { complete: false });
    const refuse = await api('POST', `/admin/import/uploads/${extra.upload.id}/assign`, { animeId: bebopId, episodeNumber: 27 });
    expect(refuse.status).toBe(404);
    const create = await api('POST', `/admin/import/uploads/${extra.upload.id}/assign`, { animeId: bebopId, episodeNumber: 27, createEpisode: true });
    expect(create.body.match.episodeNumber).toBe(27);
    expect(await AnimeEpisode.countDocuments({ anime_id: bebopId })).toBe(27);
    // Cancelling deletes the temp file.
    await api('DELETE', `/admin/import/uploads/${extra.upload.id}`);
    expect(await stat(path.join(mediaRoot(), '_uploads', `${extra.upload.id}.part`)).catch(() => null)).toBeNull();
  }, 360_000);

  test('a file that is not a video fails validation and can be retried; silent videos and movies work', async () => {
    const fake = path.join(work, 'fake.mp4');
    await writeFile(fake, '<!doctype html><html><body>not a video</body></html>'.repeat(100));
    const bad = await uploadFile(fake, 'The Dull Sword - 01.mp4');
    await drainJobs(60_000);
    const failed = await upload(bad.upload.id);
    expect(failed.status).toBe('FAILED');
    expect(failed.error).toContain('not a video file');
    expect((await api('POST', `/admin/import/uploads/${bad.upload.id}/retry`)).body.status).toBe('UPLOADED');
    await drainJobs(60_000);
    expect((await upload(bad.upload.id)).status).toBe('FAILED');
    expect((await api('GET', '/admin/import/uploads?status=FAILED')).body.total).toBe(1);

    // A silent film (no audio track), matched to the 1917 movie by its English title.
    const silent = path.join(work, 'dull.mp4');
    await generateTestSignal(silent, { seconds: 5, audioLanguages: [] });
    const movie = await uploadFile(silent, 'The Dull Sword (1917).mp4');
    expect(movie.upload.match.status).toBe('AUTO');
    await drainJobs(180_000);
    const m = await upload(movie.upload.id);
    expect(m.error).toBeNull();
    expect(m.status).toBe('READY');
    expect(m.probe.audio).toEqual([]);
  }, 240_000);

  test('upload history, storage usage and cleanup of abandoned uploads', async () => {
    const hist = await api('GET', `/admin/import/uploads?batchId=${batch}`);
    expect(hist.body.items.map((u: Json) => u.status).sort()).toEqual(['DUPLICATE', 'READY']);
    const storage = await api('GET', '/admin/import/storage');
    const local = storage.body.providers.find((p: Json) => p.type === 'LOCAL');
    expect(local.bytes).toBeGreaterThan(100_000);
    expect(local.byMediaType.VIDEO).toBeGreaterThan(0);
    expect(local.byMediaType.IMAGE).toBeGreaterThan(0);
    expect(storage.body.disk.freeBytes).toBeGreaterThan(0);

    const tiny = path.join(work, 'tiny.mkv');
    await writeFile(tiny, new Uint8Array(CHUNK + 10));
    const stale = await uploadFile(tiny, 'Cowboy Bebop - 07.mkv', { skip: [0], complete: false });
    await VideoUpload.updateOne({ _id: stale.upload.id }, { last_activity_at: new Date(Date.now() - (env.uploads.staleHours + 1) * 3600_000) });
    await enqueueJob('uploads.cleanup', {});
    await drainJobs(30_000);
    expect((await upload(stale.upload.id)).status).toBe('EXPIRED');
    expect(await stat(path.join(mediaRoot(), '_uploads', `${stale.upload.id}.part`)).catch(() => null)).toBeNull();
  }, 60_000);
});
