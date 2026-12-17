// Catalogue as users and admins see it, end to end:
//   AniList import → movie / series kinds → enrichment (themes, characters,
//   Japanese voice actors, story text) → advanced discovery (title,
//   character, voice actor, studio, genres, themes, year, description)
//   → admin Anime list and detail → "Add link" (rights confirmation, direct
//   HLS only, verified against a real origin) → the title becomes playable
//   → "upload to this episode" starts already matched → Mawy answers from
//   the catalogue when no language model is configured.
// AniList answers come from recorded responses. Requires ffmpeg.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { framingProblem } from '../Modules/Content_Access_Services/Services/providers/partnerEmbed';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../config/env';
import { AppError } from '../common/errors';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { drainJobs, startJobWorker, stopJobWorker } from '../infrastructure/queue/jobs';
import { initIdentity, type ExternalIdentity, type OAuthVerifier } from '../Modules/Identity_Services';
import { initStreaming } from '../Modules/streaming';
import { Anime, AnimeCharacter, AnimeStory, Character, Person } from '../Modules/Anime_Services/Models';
import { setAniListFetch, type AniCastMedia, type AniMedia } from '../Modules/Integrations_Services/Services/anilist';
import { MediaAsset, VideoUpload } from '../Modules/Media_Services/Models';
import { ffmpegAvailable, generateTestSignal } from '../Modules/Media_Services/Services/packager';
import { mediaRoot, setS3Client } from '../Modules/Media_Services/Services/storage';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';
delete process.env.ANTHROPIC_API_KEY;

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
const mailer = new MemoryMailer();
const work = path.resolve('.test-links-src');

async function api(method: string, p: string, body?: unknown, token = adminToken): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api/v1${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

// ── Recorded AniList data ──────────────────────────────────────────────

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
  description: 'A recorded description.',
  nextAiringEpisode: null,
  streamingEpisodes: [],
  ...over,
});

const ONE_PIECE = media({
  id: 21,
  title: { romaji: 'One Piece', english: 'One Piece', native: 'ワンピース' },
  studios: { nodes: [{ name: 'Toei Animation' }] },
  seasonYear: 1999,
  episodes: 3,
  genres: ['Action', 'Adventure', 'Comedy'],
  popularity: 900000,
  description: 'Gold Roger was known as the Pirate King. Monkey D. Luffy, a boy whose body became rubber, sets out to sea to find the legendary treasure One Piece.',
});
const FRIEREN = media({
  id: 154587,
  title: { romaji: "Frieren: Beyond Journey's End", english: "Frieren: Beyond Journey's End", native: '葬送のフリーレン' },
  studios: { nodes: [{ name: 'Madhouse' }] },
  seasonYear: 2023,
  episodes: 4,
  genres: ['Adventure', 'Drama', 'Fantasy'],
  popularity: 500000,
  description: 'An elf mage outlives her companions after their quest to defeat the Demon King and learns what it means to know people.',
});
const SUZUME = media({
  id: 142770,
  title: { romaji: 'Suzume', english: 'Suzume', native: 'すずめの戸締まり' },
  studios: { nodes: [{ name: 'CoMix Wave Films' }] },
  format: 'MOVIE',
  seasonYear: 2022,
  episodes: 1,
  duration: 122,
  genres: ['Adventure', 'Drama', 'Fantasy'],
  popularity: 200000,
  description: 'A girl closes mysterious doors across Japan that release disasters.',
});
const ALL = [ONE_PIECE, FRIEREN, SUZUME];

const person = (id: number, full: string, native: string) => ({ id, name: { full, native }, image: { medium: `https://s4.anilist.co/file/anilistcdn/staff/medium/n${id}.png` }, languageV2: 'Japanese', favourites: id });
const CAST: Record<number, AniCastMedia> = {
  21: {
    id: 21,
    tags: [
      { name: 'Pirates', rank: 96, isMediaSpoiler: false, isGeneralSpoiler: false, isAdult: false },
      { name: 'Time Skip', rank: 80, isMediaSpoiler: false, isGeneralSpoiler: false, isAdult: false },
      { name: 'Secret Ending', rank: 90, isMediaSpoiler: true, isGeneralSpoiler: false, isAdult: false },
      { name: 'Barely Voted', rank: 20, isMediaSpoiler: false, isGeneralSpoiler: false, isAdult: false },
    ],
    characters: {
      edges: [
        { role: 'MAIN', node: { id: 40, name: { full: 'Monkey D. Luffy', native: 'モンキー・D・ルフィ', alternative: ['Straw Hat'] }, image: { medium: 'https://s4.anilist.co/file/anilistcdn/character/medium/b40.png' }, favourites: 90000 }, voiceActors: [person(1, 'Mayumi Tanaka', '田中真弓')] },
        { role: 'MAIN', node: { id: 62, name: { full: 'Roronoa Zoro', native: 'ロロノア・ゾロ', alternative: [] }, image: { medium: 'https://example.com/not-anilist.png' }, favourites: 80000 }, voiceActors: [person(2, 'Kazuya Nakai', '中井和哉')] },
      ],
    },
  },
  154587: {
    id: 154587,
    tags: [{ name: 'Elf', rank: 95, isMediaSpoiler: false, isGeneralSpoiler: false, isAdult: false }],
    characters: {
      edges: [{ role: 'MAIN', node: { id: 176754, name: { full: 'Frieren', native: 'フリーレン', alternative: [] }, image: null, favourites: 50000 }, voiceActors: [person(3, 'Atsumi Tanezaki', '種﨑敦美')] }],
    },
  },
  142770: {
    id: 142770,
    tags: [{ name: 'Disaster', rank: 85, isMediaSpoiler: false, isGeneralSpoiler: false, isAdult: false }],
    characters: { edges: [{ role: 'MAIN', node: { id: 900, name: { full: 'Suzume Iwato', native: '岩戸鈴芽', alternative: [] }, image: null, favourites: 3000 }, voiceActors: [person(3, 'Atsumi Tanezaki', '種﨑敦美')] }] },
  },
};

let castRequests = 0;
function stubAniList() {
  setAniListFetch((async (_url: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Json };
    const ok = (data: unknown) => new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } });
    if (query.includes('characters(')) {
      castRequests++;
      return ok({ Page: { media: (variables.ids as number[]).map((id) => CAST[id]).filter(Boolean) } });
    }
    if (query.includes('Page(')) {
      const page = (variables.page as number) ?? 1;
      return ok({ Page: { pageInfo: { hasNextPage: false }, media: page === 1 ? ALL : [] } });
    }
    return new Response(JSON.stringify({ errors: [{ message: 'unexpected query', status: 400 }] }), { status: 400 });
  }) as unknown as typeof fetch);
}

// A source Mangawy has rights to: serves a real HLS package over plain HTTP.
let origin: ReturnType<typeof Bun.serve> | null = null;
let hlsDir = '';
function startOrigin() {
  origin = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/watch/page.html') return new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
      // Partner player pages: one meant for other sites, and pages that forbid framing.
      const html = (headers: Record<string, string>) => new Response('<html><body>player</body></html>', { headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
      if (url.pathname.startsWith('/embed/ok/')) return html({ 'content-security-policy': `default-src 'self'; frame-ancestors 'self' ${new URL(env.appUrl).origin} https://*.partner.example` });
      if (url.pathname === '/embed/none') return html({ 'content-security-policy': "frame-ancestors 'none'" });
      if (url.pathname === '/player/watch') return html({ 'x-frame-options': 'SAMEORIGIN' });
      const rel = url.pathname.replace(/^\/vod\d*\//, '');
      if (rel.includes('..')) return new Response('bad', { status: 400 });
      const file = Bun.file(path.join(hlsDir, rel));
      return (await file.exists()) ? new Response(file) : new Response('missing', { status: 404 });
    },
  });
  return origin.port;
}

async function makeHls() {
  hlsDir = path.join(work, 'hls');
  await mkdir(hlsDir, { recursive: true });
  const mp4 = path.join(work, 'src.mp4');
  await generateTestSignal(mp4, { seconds: 6, hue: 120, audioLanguages: ['ja'] });
  const p = Bun.spawn([process.env.FFMPEG_PATH || 'ffmpeg', '-y', '-v', 'error', '-i', mp4, '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_filename', path.join(hlsDir, 'seg%d.ts'), path.join(hlsDir, 'index.m3u8')], { stdout: 'pipe', stderr: 'pipe' });
  if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
}

beforeAll(async () => {
  if (!(await ffmpegAvailable())) throw new Error('ffmpeg/ffprobe are required for these tests');
  await rm(mediaRoot(), { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  (env.streaming as { allowPrivateOrigins: boolean }).allowPrivateOrigins = true;
  (env.streaming as { defaultCountry: string }).defaultCountry = 'EG';
  mongo = await MongoMemoryServer.create({ instance: { args: ['--wiredTigerCacheSizeGB', '0.25'] } });
  await connectMongo(mongo.getUri('mangawy_discovery_test'));
  await initIdentity();
  await initStreaming();
  stubAniList();
  await makeHls();
  startOrigin();
  const app = createApp({ mailer, oauth: new NoOAuth() });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  const step1 = await api('POST', '/admin/auth/login', { email: 'mangawyplatform@gmail.com', password: 'Owner-pass-12345' }, '');
  const step2 = await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code: mailer.last('ADMIN_LOGIN')!.code }, '');
  adminToken = step2.body.accessToken;
  expect(adminToken).toBeString();
  startJobWorker({ concurrency: 2 });
}, 240_000);

afterAll(async () => {
  setAniListFetch(null);
  s3?.stop(true);
  await stopJobWorker();
  origin?.stop(true);
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
  await rm(mediaRoot(), { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
});

const id = async (anilistTitle: string) => (await Anime.findOne({ title: anilistTitle }).lean())!._id;

describe('import and kinds', () => {
  test('imported titles are split into series and movies', async () => {
    const run = await api('POST', '/admin/import/sync', { type: 'discover', kind: 'TRENDING', pages: 1 });
    expect(run.status).toBe(202);
    await drainJobs(60_000);
    expect(await Anime.countDocuments()).toBe(3);
    const series = await api('GET', '/catalog/anime?kind=series&lang=en', undefined, '');
    const movies = await api('GET', '/catalog/anime?kind=movie&lang=en', undefined, '');
    expect(series.body.items.map((i: Json) => i.title).sort()).toEqual(['One Piece', "Frieren: Beyond Journey's End"].sort());
    expect(movies.body.items.map((i: Json) => [i.title, i.kind])).toEqual([['Suzume', 'movie']]);
    expect(series.body.items.every((i: Json) => i.kind === 'series' && i.playableEpisodes === 0)).toBe(true);
  });
});

describe('enrichment', () => {
  test('one AniList request brings themes, characters and voice actors for every title', async () => {
    castRequests = 0;
    const run = await api('POST', '/admin/import/sync', { type: 'enrich' });
    expect(run.status).toBe(202);
    await drainJobs(60_000);
    expect(castRequests).toBe(1); // 3 titles, batches of 50
    const op = await Anime.findById(await id('One Piece')).lean();
    // Spoiler and weakly voted themes are left out.
    expect(op!.tags).toEqual(['Pirates', 'Time Skip']);
    expect(op!.enriched_at).toBeInstanceOf(Date);
    expect(await Character.countDocuments()).toBe(4);
    // One voice actor in two titles is stored once.
    expect(await Person.countDocuments()).toBe(3);
    expect(await AnimeCharacter.countDocuments()).toBe(4);
    // Images only from AniList's CDN.
    expect((await Character.findOne({ anilist_id: 62 }).lean())!.image_url).toBeNull();
    const story = await AnimeStory.findOne({ anime_id: op!._id }).lean();
    expect(story!.text).toContain('Pirate King');
    expect(story!.text).toContain('Monkey D. Luffy');
    // Nothing left to do: a second run makes no requests.
    castRequests = 0;
    await api('POST', '/admin/import/sync', { type: 'enrich' });
    await drainJobs(60_000);
    expect(castRequests).toBe(0);
  });
});

describe('advanced discovery', () => {
  const titles = (r: { body: Json }) => r.body.items.map((i: Json) => i.title);

  test('by character, with the match explained', async () => {
    const r = await api('GET', '/catalog/discover?character=luffy&lang=en', undefined, '');
    expect(titles(r)).toEqual(['One Piece']);
    expect(r.body.items[0].match.characters[0]).toMatchObject({ name: 'Monkey D. Luffy', voiceActors: ['Mayumi Tanaka'] });
    // Alternative names and word prefixes work too.
    expect(titles(await api('GET', '/catalog/discover?character=straw%20ha', undefined, ''))).toEqual(['One Piece']);
  });

  test('by voice actor, across series and movies', async () => {
    const r = await api('GET', '/catalog/discover?voiceActor=tanezaki&lang=en', undefined, '');
    expect(titles(r).sort()).toEqual(["Frieren: Beyond Journey's End", 'Suzume'].sort());
    expect(titles(await api('GET', '/catalog/discover?voiceActor=tanezaki&kind=movie&lang=en', undefined, ''))).toEqual(['Suzume']);
  });

  test('by studio, genres, themes and year', async () => {
    expect(titles(await api('GET', '/catalog/discover?studio=madhouse&lang=en', undefined, ''))).toEqual(["Frieren: Beyond Journey's End"]);
    expect(titles(await api('GET', '/catalog/discover?genres=adventure,comedy&lang=en', undefined, ''))).toEqual(['One Piece']);
    expect(titles(await api('GET', '/catalog/discover?themes=Time%20Skip&lang=en', undefined, ''))).toEqual(['One Piece']);
    expect(titles(await api('GET', '/catalog/discover?yearFrom=2021&yearTo=2023&sort=newest&lang=en', undefined, ''))).toEqual(["Frieren: Beyond Journey's End", 'Suzume']);
    expect(titles(await api('GET', '/catalog/discover?year=1999&lang=en', undefined, ''))).toEqual(['One Piece']);
  });

  test('by story description, best match first', async () => {
    const r = await api('GET', '/catalog/discover?description=boy%20sails%20to%20sea%20for%20a%20legendary%20treasure&lang=en', undefined, '');
    expect(titles(r)[0]).toBe('One Piece');
    expect(r.body.items[0].match.storyScore).toBeGreaterThan(0);
  });

  test('filters combine', async () => {
    expect(titles(await api('GET', '/catalog/discover?voiceActor=tanezaki&studio=madhouse&lang=en', undefined, ''))).toEqual(["Frieren: Beyond Journey's End"]);
    expect((await api('GET', '/catalog/discover?character=luffy&studio=madhouse', undefined, '')).body.total).toBe(0);
  });

  test('suggestion lists for the search boxes', async () => {
    const c = await api('GET', '/catalog/discover/characters?q=fri', undefined, '');
    expect(c.body.items[0]).toMatchObject({ name: 'Frieren', anime: [{ title: "Frieren: Beyond Journey's End" }] });
    const v = await api('GET', '/catalog/discover/voice-actors?q=atsumi', undefined, '');
    expect(v.body.items[0]).toMatchObject({ name: 'Atsumi Tanezaki', roles: 2 });
    const s = await api('GET', '/catalog/discover/studios?q=toei', undefined, '');
    expect(s.body.items).toEqual([{ name: 'Toei Animation', count: 1 }]);
    const t = await api('GET', '/catalog/discover/themes', undefined, '');
    expect(t.body.items.map((x: Json) => x.name)).toContain('Pirates');
    const y = await api('GET', '/catalog/discover/years', undefined, '');
    expect(y.body).toEqual({ min: 1999, max: 2023 });
    const cast = await api('GET', `/catalog/anime/${await id('One Piece')}/cast`, undefined, '');
    expect(cast.body.items.map((x: Json) => x.name)).toEqual(['Monkey D. Luffy', 'Roronoa Zoro']);
  });

  test('input is validated', async () => {
    expect((await api('GET', '/catalog/discover?kind=cartoon', undefined, '')).status).toBe(400);
    expect((await api('GET', '/catalog/discover?description=ab', undefined, '')).status).toBe(400);
  });
});

describe('admin Anime page and video links', () => {
  test('lists every title with kind counts and video state', async () => {
    const r = await api('GET', '/admin/catalog/anime?sort=popular');
    expect(r.status).toBe(200);
    expect(r.body.counts).toMatchObject({ all: 3, movie: 1, series: 2, withVideo: 0 });
    expect(r.body.items.map((i: Json) => i.title)).toEqual(['One Piece', "Frieren: Beyond Journey's End", 'Suzume']);
    expect(r.body.items[0]).toMatchObject({ kind: 'series', episodes: 3, episodesWithVideo: 0, enriched: true, studios: ['Toei Animation'] });
    expect((await api('GET', '/admin/catalog/anime?kind=movie')).body.items.map((i: Json) => i.title)).toEqual(['Suzume']);
    expect((await api('GET', '/admin/catalog/anime?q=frieren')).body.total).toBe(1);
    // Not for regular users.
    expect((await api('GET', '/admin/catalog/anime', undefined, '')).status).toBe(401);
  });

  test('detail shows metadata, cast, AniList id and each episode with its video state', async () => {
    const d = await api('GET', `/admin/catalog/anime/${await id('Suzume')}`);
    expect(d.status).toBe(200);
    expect(d.body).toMatchObject({ kind: 'movie', anilistId: 142770 });
    expect(d.body.cast[0]).toMatchObject({ name: 'Suzume Iwato', voiceActors: [{ name: 'Atsumi Tanezaki' }] });
    expect(d.body.seasons[0].episodes).toHaveLength(1);
    expect(d.body.seasons[0].episodes[0]).toMatchObject({ episode_number: 1, videoState: 'MISSING_VIDEO', assets: [] });
  });

  test('a link needs a direct video file and confirmed rights, then plays', async () => {
    const movie = await api('GET', `/admin/catalog/anime/${await id('Suzume')}`);
    const episodeId = movie.body.seasons[0].episodes[0]._id as string;
    const host = `http://127.0.0.1:${origin!.port}`;

    const page = await api('POST', `/admin/catalog/episodes/${episodeId}/links`, { url: `${host}/watch/page.html`, confirmRights: true });
    expect(page.status).toBe(400);
    expect(page.body.error.message).toContain('.m3u8');

    const unconfirmed = await api('POST', `/admin/catalog/episodes/${episodeId}/links`, { url: `${host}/vod/index.m3u8` });
    expect(unconfirmed.status).toBe(403);
    expect(unconfirmed.body.error.details.reason).toBe('RIGHTS_NOT_CONFIRMED');

    const added = await api('POST', `/admin/catalog/episodes/${episodeId}/links`, { url: `${host}/vod/index.m3u8`, confirmRights: true, rightsReference: 'Contract CW-2026-01', languageCode: 'ja' });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ protocol: 'HLS', playable: true, problem: null, source: { host: '127.0.0.1' } });

    // Users now see the movie as watchable.
    const movies = await api('GET', '/catalog/anime?kind=movie&available=true&lang=en', undefined, '');
    expect(movies.body.items.map((i: Json) => [i.title, i.playableEpisodes])).toEqual([['Suzume', 1]]);
    const after = await api('GET', `/admin/catalog/anime/${await id('Suzume')}`);
    const ep = after.body.seasons[0].episodes[0];
    expect(ep.videoState).toBe('READY');
    expect(ep.assets[0]).toMatchObject({ source: 'LINK', url: `${host}/vod/index.m3u8`, providerActive: true });

    // A real playback session for a viewer.
    const reg = await api('POST', '/auth/register', { username: 'link_viewer', email: 'linkviewer@example.com', password: 'correct-horse-9' }, '');
    const play = await api('POST', '/stream/sessions', { episodeId }, reg.body.accessToken);
    expect(play.status).toBe(201);
    expect(play.body.source.protocol).toBe('HLS');
    const manifest = await fetch(play.body.source.url);
    expect(manifest.status).toBe(200);
    expect(await manifest.text()).toContain('#EXTM3U');

    // A second link from the same host needs no new confirmation.
    const series = await api('GET', `/admin/catalog/anime/${await id('One Piece')}`);
    const ep1 = series.body.seasons[0].episodes[0]._id as string;
    const reused = await api('POST', `/admin/catalog/episodes/${ep1}/links`, { url: `${host}/vod/index.m3u8` });
    expect(reused.status).toBe(409);
    expect(reused.body.error.message).toContain('"Suzume" episode 1');
    const second = await api('POST', `/admin/catalog/episodes/${ep1}/links`, { url: `${host}/vod2/index.m3u8` });
    expect(second.status).toBe(201);
    expect(second.body.playable).toBe(true);
    const list = await api('GET', '/admin/catalog/anime?video=some');
    expect(list.body.items.map((i: Json) => i.title).sort()).toEqual(['One Piece', 'Suzume']);
    expect((await api('GET', '/admin/catalog/anime?video=complete')).body.items.map((i: Json) => i.title)).toEqual(['Suzume']);

    // Removing a link takes the episode off again.
    const removed = await api('DELETE', `/admin/catalog/links/${second.body.assetId}`);
    expect(removed.status).toBe(200);
    expect((await api('GET', '/admin/catalog/anime?video=some')).body.items.map((i: Json) => i.title)).toEqual(['Suzume']);
  });

  test('an upload started from an episode row is matched to it already', async () => {
    const series = await api('GET', `/admin/catalog/anime/${await id("Frieren: Beyond Journey's End")}`);
    const ep2 = series.body.seasons[0].episodes[1];
    const created = await api('POST', '/admin/import/uploads', { fileName: 'whatever-name.mkv', sizeBytes: 1024, episodeId: ep2._id });
    expect(created.status).toBe(201);
    expect(created.body.upload.match).toMatchObject({ status: 'MANUAL', episodeNumber: 2 });
    const stored = await VideoUpload.findById(created.body.upload.id).lean();
    expect(stored!.match.episode_id).toBe(ep2._id);
    // The same file for another episode is a different upload, not a resume.
    const other = await api('POST', '/admin/import/uploads', { fileName: 'whatever-name.mkv', sizeBytes: 1024, episodeId: series.body.seasons[0].episodes[2]._id });
    expect(other.body.resumed).toBe(false);
    expect((await api('POST', '/admin/import/uploads', { fileName: 'x.mkv', sizeBytes: 10, episodeId: crypto.randomUUID() })).status).toBe(404);
  });
});

describe('official embeds', () => {
  test('framing rules are read like a browser reads them', () => {
    const h = (o: Record<string, string>) => new Headers(o);
    const site = ['https://mangawy.com'];
    expect(framingProblem(h({}), site)).toBeNull();
    expect(framingProblem(h({ 'x-frame-options': 'DENY' }), site)).toContain('X-Frame-Options');
    expect(framingProblem(h({ 'content-security-policy': "frame-ancestors *" }), site)).toBeNull();
    expect(framingProblem(h({ 'content-security-policy': "frame-ancestors https:" }), site)).toBeNull();
    expect(framingProblem(h({ 'content-security-policy': "frame-ancestors https://*.mangawy.com" }), site)).not.toBeNull();
    expect(framingProblem(h({ 'content-security-policy': "frame-ancestors https://*.mangawy.com" }), ['https://www.mangawy.com'])).toBeNull();
    expect(framingProblem(h({ 'content-security-policy': "script-src 'self'; frame-ancestors 'self' mangawy.com" }), site)).toBeNull();
    expect(framingProblem(h({ 'content-security-policy': "frame-ancestors 'self'" }), site)).toContain("'self'");
    // CSP wins over X-Frame-Options, as in browsers.
    expect(framingProblem(h({ 'x-frame-options': 'SAMEORIGIN', 'content-security-policy': 'frame-ancestors https://mangawy.com' }), site)).toBeNull();
  });

  test("a partner's player page plays through a session; watch pages and files are refused", async () => {
    const detail = await api('GET', `/admin/catalog/anime/${await id("Frieren: Beyond Journey's End")}`);
    const episodeId = detail.body.seasons[0].episodes[0]._id as string;
    const host = `http://127.0.0.1:${origin!.port}`;
    // Signed partner links can be long: a 450-character token must fit.
    const embedUrl = `${host}/embed/ok/frieren-1?t=${'AbFUfPzX7igM5JfgbE1T'.repeat(23)}&autoplay=1`;
    expect(embedUrl.length).toBeGreaterThan(470);

    const unconfirmed = await api('POST', `/admin/catalog/episodes/${episodeId}/embeds`, { url: embedUrl });
    expect(unconfirmed.status).toBe(403);
    expect(unconfirmed.body.error.details.reason).toBe('RIGHTS_NOT_CONFIRMED');
    expect(unconfirmed.body.error.message).toContain('allows Mangawy to show its player');

    const file = await api('POST', `/admin/catalog/episodes/${episodeId}/embeds`, { url: `${host}/vod/index.m3u8`, confirmRights: true });
    expect(file.status).toBe(400);
    expect(file.body.error.message).toContain('Add link');

    const watchPage = await api('POST', `/admin/catalog/episodes/${episodeId}/embeds`, { url: `${host}/player/watch`, confirmRights: true, rightsReference: 'Partner embed terms 2026' });
    expect(watchPage.status).toBe(400);
    expect(watchPage.body.error.message).toContain('X-Frame-Options');
    const none = await api('POST', `/admin/catalog/episodes/${episodeId}/embeds`, { url: `${host}/embed/none` });
    expect(none.status).toBe(400);
    expect(none.body.error.message).toContain("'none'");
    // Refused pages are not kept as sources, and the episode stays off.
    const before = await api('GET', `/admin/catalog/anime/${await id("Frieren: Beyond Journey's End")}`);
    expect(before.body.seasons[0].episodes[0].assets.filter((a: Json) => a.is_active)).toEqual([]);

    const added = await api('POST', `/admin/catalog/episodes/${episodeId}/embeds`, { url: embedUrl, languageCode: 'ja' });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ protocol: 'EMBED', playable: true, source: { name: 'Official embed: 127.0.0.1', host: '127.0.0.1' } });
    const after = await api('GET', `/admin/catalog/anime/${await id("Frieren: Beyond Journey's End")}`);
    expect(after.body.seasons[0].episodes[0].assets.find((a: Json) => a.is_active)).toMatchObject({ source: 'EMBED', protocol: 'EMBED', url: embedUrl });
    const cards = await api('GET', '/catalog/anime?kind=series&available=true&lang=en', undefined, '');
    expect(cards.body.items.find((i: Json) => i.title === "Frieren: Beyond Journey's End")?.playableEpisodes).toBe(1);

    const reg = await api('POST', '/auth/register', { username: 'embed_viewer', email: 'embedviewer@example.com', password: 'correct-horse-9' }, '');
    const play = await api('POST', '/stream/sessions', { episodeId }, reg.body.accessToken);
    expect(play.status).toBe(201);
    expect(play.body.source).toMatchObject({ protocol: 'EMBED', mimeType: 'text/html', url: embedUrl, provider: { name: 'Official embed: 127.0.0.1' } });
    const refreshed = await api('POST', `/stream/sessions/${play.body.session.id}/refresh`, {}, reg.body.accessToken);
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.source.url).toBe(embedUrl);

    // Removing it takes the episode off again.
    expect((await api('DELETE', `/admin/catalog/links/${added.body.assetId}`)).status).toBe(200);
    const gone = await api('POST', '/stream/sessions', { episodeId }, reg.body.accessToken);
    expect(gone.status).toBe(503);
  });
});

describe('Mawy', () => {
  test('without a language model, answers from the catalogue', async () => {
    expect((await api('GET', '/ai/companion/status', undefined, '')).body.engine).toBe('catalogue');
    const r = await api('POST', '/ai/companion/reply', { message: 'frieren', locale: 'en', history: [] }, '');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ engine: 'catalogue', emotion: 'happy' });
    expect(r.body.titles.map((t: Json) => t.title)).toEqual(["Frieren: Beyond Journey's End"]);
    expect(r.body.anime).toEqual([r.body.titles[0].id]);
    const story = await api('POST', '/ai/companion/reply', { message: 'a girl who closes doors that release disasters', locale: 'ar' }, '');
    expect(story.body.titles[0].title).toBe('Suzume');
    expect(story.body.text).toContain('مانجاوي');
    const none = await api('POST', '/ai/companion/reply', { message: 'qwxyz', locale: 'en' }, '');
    expect(none.body).toMatchObject({ titles: [], emotion: 'thinking' });
    expect((await api('POST', '/ai/companion/reply', { message: '' }, '')).status).toBe(400);
  });

  test('reads "like X", genres, movie or series, and Arabic names', async () => {
    const like = await api('POST', '/ai/companion/reply', { message: 'recommend a movie like Frieren', locale: 'en' }, '');
    expect(like.body.text).toBe("If you liked Frieren: Beyond Journey's End, try these:");
    expect(like.body.titles.map((t: Json) => t.title)).toEqual(['Suzume']);

    // Arabic message on an English app: Arabic name, Arabic answer.
    const ar = await api('POST', '/ai/companion/reply', { message: 'رشحلي حاجة زي ون بيس', locale: 'en' }, '');
    expect(ar.body.text).toBe('لو عجبك One Piece، جرّب دول:');
    expect(ar.body.titles.length).toBeGreaterThan(0);
    expect(ar.body.titles.map((t: Json) => t.title)).not.toContain('One Piece');

    const action = await api('POST', '/ai/companion/reply', { message: 'رشحلي انمي اكشن', locale: 'ar' }, '');
    expect(action.body.titles.length).toBeGreaterThan(0);
    expect(action.body.titles.map((t: Json) => t.title)).toContain('One Piece');
    expect(action.body.titles.every((t: Json) => t.genres.some((g: Json) => g.slug === 'action'))).toBe(true);

    const movies = await api('POST', '/ai/companion/reply', { message: 'any good movies?', locale: 'en' }, '');
    expect(movies.body.titles.map((t: Json) => t.kind)).toEqual(['movie']);

    const anything = await api('POST', '/ai/companion/reply', { message: 'what should I watch?', locale: 'en' }, '');
    expect(anything.body.titles.length).toBeGreaterThan(0);
  });

  test('search understands the Arabic names of well-known titles', async () => {
    const d = await api('GET', `/catalog/discover?q=${encodeURIComponent('ون بيس')}`, undefined, '');
    expect(d.body.items.map((i: Json) => i.title)).toEqual(['One Piece']);
    const c = await api('GET', `/catalog/anime?q=${encodeURIComponent('ون بيس')}`, undefined, '');
    expect(c.body.items.map((i: Json) => i.title)).toEqual(['One Piece']);
  });
});

// ── Object storage ─────────────────────────────────────────────────────
// A small S3-compatible server (path-style PUT/GET/HEAD/DELETE with Range),
// so the real Bun S3 client, signing and presigned URLs are exercised.
const bucket = new Map<string, { body: Uint8Array; type: string }>();
let s3: ReturnType<typeof Bun.serve> | null = null;
function startFakeS3() {
  s3 = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      const [, name, ...rest] = url.pathname.split('/');
      if (name !== 'test-bucket') return new Response('NoSuchBucket', { status: 404 });
      const key = decodeURIComponent(rest.join('/'));
      if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const keys = [...bucket.keys()].filter((k) => k.startsWith(prefix));
        return new Response(`<?xml version="1.0"?><ListBucketResult><Name>test-bucket</Name><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key><Size>${bucket.get(k)!.body.length}</Size></Contents>`).join('')}</ListBucketResult>`, { headers: { 'content-type': 'application/xml' } });
      }
      if (req.method === 'PUT') {
        bucket.set(key, { body: new Uint8Array(await req.arrayBuffer()), type: req.headers.get('content-type') ?? 'application/octet-stream' });
        return new Response('', { headers: { etag: '"x"' } });
      }
      if (req.method === 'DELETE') {
        bucket.delete(key);
        return new Response(null, { status: 204 });
      }
      const obj = bucket.get(key);
      if (!obj) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers.get('range') ?? '');
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Number(range[2]) : obj.body.length - 1;
        const part = obj.body.subarray(start, end + 1);
        return new Response(req.method === 'HEAD' ? null : part, { status: 206, headers: { 'content-type': obj.type, 'content-length': String(part.length), 'content-range': `bytes ${start}-${end}/${obj.body.length}` } });
      }
      return new Response(req.method === 'HEAD' ? null : obj.body, { headers: { 'content-type': obj.type, 'content-length': String(obj.body.length) } });
    },
  });
  return s3.port;
}

async function filesIn(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await filesIn(full)));
    else out.push(full);
  }
  return out;
}

describe('uploads go to object storage', () => {
  test('an uploaded episode is packaged, moved to the bucket and played from it', async () => {
    const port = startFakeS3();
    const st = env.storage as { bucket: string; region: string; endpoint: string; accessKeyId: string; secretAccessKey: string; publicUrl: string };
    Object.assign(st, { bucket: 'test-bucket', region: 'us-east-1', endpoint: `http://127.0.0.1:${port}`, accessKeyId: 'test-key', secretAccessKey: 'test-secret', publicUrl: `http://127.0.0.1:${port}/test-bucket/public/` });
    setS3Client(null);
    try {
      const rights = await api('POST', '/admin/import/rights', { reference: 'MANGAWY-OWN-UPLOADS-TEST', territories: ['WW'], expiresAt: new Date(Date.now() + 365 * 86400_000).toISOString() });
      expect(rights.status).toBe(200);
      expect(rights.body.health?.ok ?? rights.body.health?.status).toBeTruthy();

      const detail = await api('GET', `/admin/catalog/anime/${await id("Frieren: Beyond Journey's End")}`);
      const ep = detail.body.seasons[0].episodes[3];
      const video = path.join(work, 'frieren-04.mp4');
      await generateTestSignal(video, { seconds: 6, hue: 200, audioLanguages: ['ja'] });
      const bytes = new Uint8Array(await readFile(video));
      const created = await api('POST', '/admin/import/uploads', { fileName: 'frieren-04.mp4', sizeBytes: bytes.length, episodeId: ep._id });
      expect(created.status).toBe(201);
      const u = created.body.upload;
      for (let i = 0; i < u.totalChunks; i++) {
        const chunk = bytes.subarray(i * u.chunkSize, Math.min(bytes.length, (i + 1) * u.chunkSize));
        const r = await fetch(`${base}/api/v1/admin/import/uploads/${u.id}/chunks/${i}`, { method: 'PUT', headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/octet-stream', 'x-chunk-sha256': createHash('sha256').update(chunk).digest('hex') }, body: chunk });
        expect(r.status).toBe(200);
      }
      expect((await api('POST', `/admin/import/uploads/${u.id}/complete`)).status).toBe(200);
      await drainJobs(240_000);
      const done = await api('GET', `/admin/import/uploads/${u.id}`);
      expect(done.body.error).toBeNull();
      expect(done.body.status).toBe('READY');

      // Package, thumbnail in the bucket; nothing left for this episode on the server.
      const keys = [...bucket.keys()];
      const prefix = `anime/${ep.anime_id}/${ep._id}`;
      expect(keys).toContain(`public/${prefix}/thumbnail.jpg`);
      expect(keys.some((k) => k.startsWith(`media/${prefix}/`) && k.endsWith('/hls/master.m3u8'))).toBe(true);
      expect(keys.some((k) => k.startsWith(`media/${prefix}/`) && (k.endsWith('.ts') || k.endsWith('.m4s')))).toBe(true);
      expect(bucket.get(`public/${prefix}/thumbnail.jpg`)!.type).toBe('image/jpeg');
      expect(await filesIn(path.join(mediaRoot(), 'anime', ep.anime_id, ep._id))).toEqual([]);
      const thumb = await MediaAsset.findOne({ storage_key: `${prefix}/thumbnail.jpg` }).lean();
      expect(thumb).toBeTruthy();

      // Users see the thumbnail at the public bucket URL.
      const list = await api('GET', `/catalog/anime/${ep.anime_id}/episodes?lang=en`, undefined, '');
      const listed = list.body.items.find((e: Json) => e.id === ep._id);
      expect(listed.hasVideo).toBe(true);
      expect(listed.thumbnailUrl).toBe(`http://127.0.0.1:${port}/test-bucket/public/${prefix}/thumbnail.jpg`);

      // Playback: the manifest, a variant and a segment all come out of the bucket through signed links.
      const reg = await api('POST', '/auth/register', { username: 'bucket_viewer', email: 'bucketviewer@example.com', password: 'correct-horse-7' }, '');
      const play = await api('POST', '/stream/sessions', { episodeId: ep._id }, reg.body.accessToken);
      expect(play.status).toBe(201);
      expect(play.body.source.url).toContain('/api/v1/playback/');
      const master = await (await fetch(play.body.source.url)).text();
      expect(master).toContain('#EXTM3U');
      const variantRel = master.split('\n').find((l) => l.trim() && !l.startsWith('#'))!.trim();
      const variantUrl = new URL(variantRel, play.body.source.url).toString();
      const variant = await (await fetch(variantUrl)).text();
      const segRel = variant.split('\n').find((l) => l.trim() && !l.startsWith('#'))!.trim();
      const seg = await fetch(new URL(segRel, variantUrl));
      expect(seg.status).toBe(200);
      expect((await seg.arrayBuffer()).byteLength).toBeGreaterThan(1000);
      const partial = await fetch(new URL(segRel, variantUrl), { headers: { range: 'bytes=0-99' } });
      expect(partial.status).toBe(206);
      expect((await partial.arrayBuffer()).byteLength).toBe(100);
      // A tampered link is refused before the bucket is touched.
      expect((await fetch(play.body.source.url.replace('/playback/', '/playback/x'))).status).toBe(403);
    } finally {
      Object.assign(st, { bucket: '', accessKeyId: '', secretAccessKey: '', endpoint: '', publicUrl: '' });
      setS3Client(null);
    }
  }, 300_000);
});
