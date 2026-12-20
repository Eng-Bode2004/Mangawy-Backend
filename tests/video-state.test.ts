// "Does this title have a video?" as the admin list, the admin title page and
// the website's Ready filter all answer it, for embeds, links and uploads; and
// uploads that are resumed after the server lost the partial file or that send
// the same file again. Requires ffmpeg.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
import { StreamingAsset, Subtitle } from '../Modules/Content_Access_Services/Models';
import { MediaAsset, VideoUpload } from '../Modules/Media_Services/Models';
import { generateTestSignal } from '../Modules/Media_Services/Services/packager';
import { mediaRoot, prepareMediaRoot, setS3Client, storageError } from '../Modules/Media_Services/Services/storage';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';
// Where the server falls back when the media folder is not writable: inside this test's folder.
process.env.MEDIA_FALLBACK_ROOTS = [path.resolve('.test-video-state/fallback-small'), path.resolve('.test-video-state/fallback-big')].join(',');

class NoOAuth implements OAuthVerifier {
  async verify(): Promise<ExternalIdentity> {
    throw new AppError('INVALID_TOKEN', 'not used');
  }
}

type Json = Record<string, any>;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let token = '';
const mailer = new MemoryMailer();
const work = path.resolve('.test-video-state');

async function api(method: string, p: string, body?: unknown, auth = token): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api/v1${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

async function addTitle(title: string, format: 'TV' | 'MOVIE', episodes: number) {
  const a = await api('POST', '/admin/catalog/anime', { title, format, status: 'FINISHED', is_published: true });
  const animeId = a.body.anime._id as string;
  const s = await api('POST', `/admin/catalog/anime/${animeId}/seasons`, { season_number: 1 });
  const ids: string[] = [];
  for (let n = 1; n <= episodes; n++) ids.push((await api('POST', `/admin/catalog/seasons/${s.body._id}/episodes`, { episode_number: n, is_published: true })).body._id);
  return { animeId, ids };
}

const adminStates = async (animeId: string) => ((await api('GET', `/admin/catalog/anime/${animeId}`)).body.seasons[0].episodes as Json[]).map((e) => e.videoState);
const adminList = async (video: string) => ((await api('GET', `/admin/catalog/anime?video=${video}`)).body.items as Json[]).map((i) => i.title).sort();
const websiteReady = async (kind: string) => ((await api('GET', `/catalog/anime?kind=${kind}&available=true&lang=en`, undefined, '')).body.items as Json[]).map((i) => [i.title, i.playableEpisodes]);

async function start(file: string, episodeId: string, over: Json = {}) {
  const bytes = new Uint8Array(await readFile(file));
  const r = await api('POST', '/admin/import/uploads', { fileName: path.basename(file), sizeBytes: bytes.length, lastModified: 1, episodeId, ...over });
  return { status: r.status, upload: r.body.upload as Json, resumed: r.body.resumed as boolean, bytes };
}
async function send(u: Json, bytes: Uint8Array) {
  for (let i = 0; i < u.totalChunks; i++) {
    if (u.receivedChunks.includes(i)) continue;
    const chunk = bytes.subarray(i * u.chunkSize, Math.min(bytes.length, (i + 1) * u.chunkSize));
    const r = await fetch(`${base}/api/v1/admin/import/uploads/${u.id}/chunks/${i}`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream', 'x-chunk-sha256': createHash('sha256').update(chunk).digest('hex') }, body: chunk });
    if (r.status !== 200) return r.status;
  }
  const done = await api('POST', `/admin/import/uploads/${u.id}/complete`);
  if (done.status !== 200) return done.status;
  await drainJobs(120_000);
  return (await api('GET', `/admin/import/uploads/${u.id}`)).body;
}

beforeAll(async () => {
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  // Its own media folder: never the developer's real one.
  (env.streaming as { mediaRoot: string }).mediaRoot = path.join(work, 'media');
  (env.streaming as { defaultCountry: string }).defaultCountry = 'EG';
  mongo = await MongoMemoryServer.create({ instance: { args: ['--wiredTigerCacheSizeGB', '0.25'] } });
  await connectMongo(mongo.getUri('mangawy_video_state_test'));
  await initIdentity();
  await initStreaming();
  const app = createApp({ mailer, oauth: new NoOAuth() });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  const step1 = await api('POST', '/admin/auth/login', { email: 'mangawyplatform@gmail.com', password: 'Owner-pass-12345' }, '');
  const step2 = await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code: mailer.last('ADMIN_LOGIN')!.code }, '');
  token = step2.body.accessToken;
  expect(token).toBeString();
  startJobWorker({ concurrency: 1 });
}, 120_000);

afterAll(async () => {
  await stopJobWorker();
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
  await rm(work, { recursive: true, force: true });
});

describe('embeds and links count as video', () => {
  test('a movie with an embed is ready in the admin and on the website straight away', async () => {
    const movie = await addTitle('Embedded Movie', 'MOVIE', 1);
    expect(await websiteReady('movie')).toEqual([]);
    expect((await api('POST', `/admin/catalog/episodes/${movie.ids[0]}/embeds`, { url: 'https://partner.example.com/e/movie-1', languageCode: 'ja' })).status).toBe(201);

    expect(await adminStates(movie.animeId)).toEqual(['READY']);
    expect(await adminList('complete')).toEqual(['Embedded Movie']);
    const list = await api('GET', '/admin/catalog/anime?kind=movie');
    expect(list.body.items[0]).toMatchObject({ title: 'Embedded Movie', episodes: 1, episodesWithVideo: 1 });
    expect(list.body.counts).toMatchObject({ withVideo: 1, episodesWithVideo: 1 });
    expect(await websiteReady('movie')).toEqual([['Embedded Movie', 1]]);

    // Embeds marked unavailable by the old page check still play, so they still count.
    await StreamingAsset.updateMany({ episode_id: movie.ids[0] }, { availability: 'UNAVAILABLE' });
    expect(await adminStates(movie.animeId)).toEqual(['READY']);
  });

  test('series count per episode; removed links and dead video files do not count', async () => {
    const series = await addTitle('Linked Series', 'TV', 3);
    const link = await api('POST', `/admin/catalog/episodes/${series.ids[0]}/links`, { url: 'https://cdn.example.com/1/index.m3u8', languageCode: 'ja' });
    const embed = await api('POST', `/admin/catalog/episodes/${series.ids[1]}/embeds`, { url: 'https://partner.example.com/e/2', languageCode: 'ja' });
    expect(await adminStates(series.animeId)).toEqual(['READY', 'READY', 'MISSING_VIDEO']);
    expect(await websiteReady('series')).toEqual([['Linked Series', 2]]);

    await StreamingAsset.updateOne({ _id: link.body.assetId }, { availability: 'UNAVAILABLE' });
    await api('DELETE', `/admin/catalog/links/${embed.body.assetId}`);
    expect(await adminStates(series.animeId)).toEqual(['MISSING_VIDEO', 'MISSING_VIDEO', 'MISSING_VIDEO']);
    expect(await websiteReady('series')).toEqual([]);
  });
});

describe('uploads from the Anime page', () => {
  test('an uploaded video is ready once streaming is confirmed, and not before', async () => {
    const t = await addTitle('Uploaded Movie', 'MOVIE', 2);
    const a = path.join(work, 'a.mp4');
    await generateTestSignal(a, { seconds: 2, hue: 10, audioLanguages: ['ja'] });
    const first = await start(a, t.ids[0]!);
    expect(await send(first.upload, first.bytes)).toMatchObject({ status: 'READY', error: null });
    expect(await adminStates(t.animeId)).toEqual(['MISSING_VIDEO', 'MISSING_VIDEO']);
    expect((await api('GET', '/admin/import/overview')).body.rights.active).toBe(false);

    expect((await api('POST', '/admin/import/rights', { reference: 'TEST-OWN-UPLOADS', territories: ['WW'], expiresAt: new Date(Date.now() + 86400_000 * 30).toISOString() })).status).toBe(200);
    expect(await adminStates(t.animeId)).toEqual(['READY', 'MISSING_VIDEO']);
    expect((await websiteReady('movie')).find(([title]) => title === 'Uploaded Movie')).toEqual(['Uploaded Movie', 1]);

    // The same file again for the same episode changes nothing and says so.
    const again = await start(a, t.ids[0]!, { lastModified: 2, replaceExisting: true });
    expect(await send(again.upload, again.bytes)).toMatchObject({ status: 'DUPLICATE', duplicateOf: first.upload.id, error: expect.stringContaining('already this episode') });
    // For another episode the admin chose, it is a real upload.
    const other = await start(a, t.ids[1]!, { lastModified: 2 });
    expect(await send(other.upload, other.bytes)).toMatchObject({ status: 'READY' });
    expect(await adminStates(t.animeId)).toEqual(['READY', 'READY']);

    // Replaced by B, then back to A: both are processed.
    const b = path.join(work, 'b.mp4');
    await generateTestSignal(b, { seconds: 2, hue: 200, audioLanguages: ['ja'] });
    const toB = await start(b, t.ids[0]!, { replaceExisting: true });
    expect(await send(toB.upload, toB.bytes)).toMatchObject({ status: 'READY' });
    const backToA = await start(a, t.ids[0]!, { lastModified: 3, replaceExisting: true });
    expect(await send(backToA.upload, backToA.bytes)).toMatchObject({ status: 'READY' });
  }, 180_000);

  test('an upload resumes from the start when the server lost the partial file', async () => {
    const t = await addTitle('Resumed Movie', 'MOVIE', 1);
    const file = path.join(work, 'c.mp4');
    await generateTestSignal(file, { seconds: 2, hue: 90, audioLanguages: ['ja'] });
    const u = env.uploads as { chunkBytes: number };
    const chunkBytes = u.chunkBytes;
    u.chunkBytes = 8 * 1024;
    try {
      const first = await start(file, t.ids[0]!);
      expect(first.upload.totalChunks).toBeGreaterThan(1);
      const chunk = first.bytes.subarray(0, first.upload.chunkSize);
      const put = await fetch(`${base}/api/v1/admin/import/uploads/${first.upload.id}/chunks/0`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, body: chunk });
      expect(put.status).toBe(200);
      // Normal resume keeps what arrived.
      expect((await start(file, t.ids[0]!)).upload.receivedChunks).toEqual([0]);
      // A redeploy empties the disk.
      await rm(path.join(work, 'media', '_uploads'), { recursive: true, force: true });
      const resumed = await start(file, t.ids[0]!);
      expect(resumed).toMatchObject({ resumed: true, upload: { id: first.upload.id, receivedChunks: [], bytesReceived: 0 } });
      expect(await send(resumed.upload, resumed.bytes)).toMatchObject({ status: 'READY' });
    } finally {
      u.chunkBytes = chunkBytes;
    }
  }, 120_000);
});

describe('a server that cannot store videos', () => {
  test('says why, leaves no stuck upload, and uses the temporary folder after a restart', async () => {
    const t = await addTitle('Unwritable', 'MOVIE', 1);
    const file = path.join(work, 'd.mp4');
    await generateTestSignal(file, { seconds: 2, hue: 150, audioLanguages: ['ja'] });
    const st = env.streaming as { mediaRoot: string };
    const real = st.mediaRoot;
    // A path that exists but cannot hold files, like a volume this process may not write to.
    st.mediaRoot = path.join(work, 'blocked');
    await writeFile(st.mediaRoot, 'not a folder');
    try {
      const bytes = await readFile(file);
      const failed = await api('POST', '/admin/import/uploads', { fileName: 'd.mp4', sizeBytes: bytes.length, episodeId: t.ids[0] });
      expect(failed.status).toBe(503);
      expect(failed.body.error.code).toBe('STORAGE_UNAVAILABLE');
      expect(failed.body.error.message).toContain(st.mediaRoot);
      expect(failed.body.error.message).toContain('MEDIA_ROOT');
      expect(await VideoUpload.countDocuments({ 'match.episode_id': t.ids[0] })).toBe(0);
      expect(await adminStates(t.animeId)).toEqual(['MISSING_VIDEO']);
      expect((await api('GET', '/admin/import/overview')).body.storage).toMatchObject({ ok: false, path: st.mediaRoot });

      // Start-up checks the folder by writing to it, and falls back.
      expect(await prepareMediaRoot()).toContain('not writable');
      expect(mediaRoot()).not.toBe(st.mediaRoot);
      expect(mediaRoot()).toContain('fallback-');
      expect((await api('GET', '/admin/import/overview')).body.storage.freeBytes).toBeGreaterThan(0);
      expect((await readdir(mediaRoot())).filter((n) => n.startsWith('.write-check'))).toEqual([]);
      expect((await api('GET', '/admin/import/overview')).body.storage).toMatchObject({ ok: true, usingFallback: true });
      const up = await start(file, t.ids[0]!);
      expect(await send(up.upload, up.bytes)).toMatchObject({ status: 'READY', error: null });
      expect(await adminStates(t.animeId)).toEqual(['READY']);
      await rm(path.join(mediaRoot(), 'anime', t.animeId), { recursive: true, force: true });
    } finally {
      st.mediaRoot = real;
      expect(await prepareMediaRoot()).toBeNull();
    }
    expect(mediaRoot()).toBe(path.resolve(real));
  }, 120_000);

  test('a file too big for the free space is refused before it is sent', async () => {
    const t = await addTitle('Huge', 'MOVIE', 1);
    const u = env.uploads as { maxFileBytes: number };
    const max = u.maxFileBytes;
    u.maxFileBytes = Number.MAX_SAFE_INTEGER;
    try {
      const r = await api('POST', '/admin/import/uploads', { fileName: 'huge.mkv', sizeBytes: 2 ** 50, episodeId: t.ids[0] });
      expect(r.status).toBe(503);
      expect(r.body.error.message).toContain('MB free');
    } finally {
      u.maxFileBytes = max;
    }
  });

  test('disk errors are explained, other errors are left alone', () => {
    const disk = (code: string) => (storageError(Object.assign(new Error(code), { code, syscall: 'open' })) as Error).message;
    expect(disk('EACCES')).toContain('no permission');
    expect(disk('EROFS')).toContain('read-only');
    expect(disk('ENOSPC')).toContain('disk is full');
    const other = new Error('nope');
    expect(storageError(other)).toBe(other);
  });
});

describe('deleting an uploaded video', () => {
  // A small S3-compatible bucket; `refuse` makes it answer deletes with AccessDenied.
  const objects = new Map<string, Uint8Array>();
  let refuse = false;
  const startBucket = () =>
    Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url);
        const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
        if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
          const found = [...objects.keys()].filter((k) => k.startsWith(url.searchParams.get('prefix') ?? ''));
          // Two per page, so deleting a package takes several rounds.
          return new Response(`<?xml version="1.0"?><ListBucketResult><Name>b</Name><IsTruncated>${found.length > 2}</IsTruncated>${found.slice(0, 2).map((k) => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join('')}</ListBucketResult>`, { headers: { 'content-type': 'application/xml' } });
        }
        if (req.method === 'PUT') {
          objects.set(key, new Uint8Array(await req.arrayBuffer()));
          return new Response('', { headers: { etag: '"x"' } });
        }
        if (req.method === 'DELETE') {
          if (refuse) return new Response('<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>', { status: 403 });
          objects.delete(key);
          return new Response(null, { status: 204 });
        }
        const body = objects.get(key);
        if (!body) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
        return new Response(req.method === 'HEAD' ? null : body, { headers: { 'content-length': String(body.length) } });
      },
    });

  test('removes its files from the bucket and every record, and nothing of other episodes', async () => {
    const s3 = startBucket();
    const st = env.storage as { bucket: string; endpoint: string; accessKeyId: string; secretAccessKey: string };
    const before = { ...st };
    Object.assign(st, { bucket: 'b', endpoint: `http://127.0.0.1:${s3.port}`, accessKeyId: 'k', secretAccessKey: 's' });
    setS3Client(null);
    try {
      const t = await addTitle('Delete Me', 'TV', 2);
      const [one, two] = t.ids as [string, string];
      const file = path.join(work, 'e.mp4');
      await generateTestSignal(file, { seconds: 2, hue: 10, audioLanguages: ['ja'] });
      const other = path.join(work, 'f.mp4');
      await generateTestSignal(other, { seconds: 2, hue: 250, audioLanguages: ['ja'] });

      expect((await api('DELETE', `/admin/import/episodes/${one}/video`)).status).toBe(404);

      const up = await start(file, one);
      await fetch(`${base}/api/v1/admin/import/uploads/${up.upload.id}/subtitles?filename=e.ar.srt&language=ar`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, body: '1\n00:00:00,000 --> 00:00:01,000\nمرحبا\n' });
      expect(await send(up.upload, up.bytes)).toMatchObject({ status: 'READY', error: null });
      const up2 = await start(other, two);
      expect(await send(up2.upload, up2.bytes)).toMatchObject({ status: 'READY' });

      const keysOf = (id: string) => [...objects.keys()].filter((k) => k.includes(`/${id}/`));
      const kept = keysOf(two).sort();
      expect(keysOf(one).length).toBeGreaterThan(4);
      expect(keysOf(one).some((k) => k.endsWith('/subs/ar.vtt'))).toBe(true);
      expect(keysOf(one).some((k) => k.startsWith('public/') && k.endsWith('thumbnail.jpg'))).toBe(true);

      // Not while another upload for the episode is being processed.
      await VideoUpload.updateOne({ _id: up.upload.id }, { status: 'PROCESSING' });
      expect((await api('DELETE', `/admin/import/episodes/${one}/video`)).status).toBe(409);
      await VideoUpload.updateOne({ _id: up.upload.id }, { status: 'READY' });

      // Storage refuses: said plainly, the video no longer plays, and it can be retried.
      refuse = true;
      const failed = await api('DELETE', `/admin/import/episodes/${one}/video`);
      expect(failed.status).toBe(503);
      expect(failed.body.error.message).toContain('did not delete');
      expect(keysOf(one).length).toBeGreaterThan(4);
      expect(await adminStates(t.animeId)).toEqual(['MISSING_VIDEO', 'READY']);
      refuse = false;

      const done = await api('DELETE', `/admin/import/episodes/${one}/video`);
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({ deletedSubtitles: 1, otherSources: 0 });
      expect(done.body.deletedVideos).toBeGreaterThan(0);
      expect(keysOf(one)).toEqual([]);
      expect(keysOf(two).sort()).toEqual(kept);

      expect(await StreamingAsset.countDocuments({ episode_id: one })).toBe(0);
      expect(await Subtitle.countDocuments({ episode_id: one })).toBe(0);
      expect(await VideoUpload.countDocuments({ 'match.episode_id': one })).toBe(0);
      expect(await MediaAsset.countDocuments({ storage_key: { $regex: one } })).toBe(0);
      expect(await adminStates(t.animeId)).toEqual(['MISSING_VIDEO', 'READY']);
      expect((await websiteReady('series')).find(([title]) => title === 'Delete Me')).toEqual(['Delete Me', 1]);

      // The same file can be uploaded again.
      const again = await start(file, one);
      expect(await send(again.upload, again.bytes)).toMatchObject({ status: 'READY' });
      expect(keysOf(one).length).toBeGreaterThan(4);
    } finally {
      refuse = false;
      Object.assign(st, before);
      setS3Client(null);
      s3.stop(true);
    }
  }, 240_000);

  test('keeps an embed on the same episode, and works with files on the server', async () => {
    const t = await addTitle('Both Sources', 'MOVIE', 1);
    const file = path.join(work, 'g.mp4');
    await generateTestSignal(file, { seconds: 2, hue: 80, audioLanguages: ['ja'] });
    expect((await api('POST', `/admin/catalog/episodes/${t.ids[0]}/embeds`, { url: 'https://player.example.com/e/9', languageCode: 'ja' })).status).toBeLessThan(300);
    const up = await start(file, t.ids[0]!, { replaceExisting: true });
    expect(await send(up.upload, up.bytes)).toMatchObject({ status: 'READY' });
    const folder = path.join(mediaRoot(), 'anime', t.animeId, t.ids[0]!);
    const files = async () => (await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => [])).filter((f) => f.isFile()).length;
    expect(await files()).toBeGreaterThan(3);
    expect((await api('DELETE', `/admin/import/episodes/${t.ids[0]}/video`)).body).toMatchObject({ otherSources: 1 });
    expect(await files()).toBe(0);
    expect(await adminStates(t.animeId)).toEqual(['READY']);
    expect((await api('DELETE', `/admin/import/episodes/${t.ids[0]}/video`, undefined, '')).status).toBe(401);
  }, 120_000);
});
