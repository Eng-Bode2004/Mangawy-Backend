// Videos kept in the storage bucket while they are converted (for servers with
// almost no disk, like Thalmet's 64 MB): chunks go to the bucket, ffmpeg reads
// them through the local range reader, HLS segments go to the bucket while they
// are made. Uses a stand-in S3 bucket (with byte ranges) and a stand-in MEGA.
// Requires ffmpeg.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import type { Server } from 'node:http';
import path from 'node:path';
import { API, encrypt } from 'megajs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../config/env';
import { AppError } from '../common/errors';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { BackgroundJob, drainJobs, startJobWorker, stopJobWorker } from '../infrastructure/queue/jobs';
import { initIdentity, type ExternalIdentity, type OAuthVerifier } from '../Modules/Identity_Services';
import { initStreaming } from '../Modules/streaming';
import { setMegaApi } from '../Modules/Media_Services/Services/megaImport';
import { generateTestSignal, videoPlan, type ProbeResult } from '../Modules/Media_Services/Services/packager';
import { VideoUpload } from '../Modules/Media_Services/Models';
import { freeBytes, mediaRoot, setS3Client } from '../Modules/Media_Services/Services/storage';
import { chooseStaging } from '../Modules/Media_Services/Services/uploads/staging';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';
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
const work = path.resolve('tmp/test-upload-staging');
const CHUNK = 256 * 1024;

async function api(method: string, p: string, body?: unknown, auth = token): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api/v1${p}`, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}
async function addTitle(title: string, episodes: number) {
  const a = await api('POST', '/admin/catalog/anime', { title, format: 'TV', status: 'FINISHED', is_published: true });
  const animeId = a.body.anime._id as string;
  const s = await api('POST', `/admin/catalog/anime/${animeId}/seasons`, { season_number: 1 });
  const ids: string[] = [];
  for (let n = 1; n <= episodes; n++) ids.push((await api('POST', `/admin/catalog/seasons/${s.body._id}/episodes`, { episode_number: n, is_published: true })).body._id);
  return { animeId, ids };
}
const putChunk = (id: string, i: number, bytes: Uint8Array) =>
  fetch(`${base}/api/v1/admin/import/uploads/${id}/chunks/${i}`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, body: bytes.subarray(i * CHUNK, (i + 1) * CHUNK) });

// ── Stand-in S3 bucket (path style, byte ranges, paged listing) ─────────
const objects = new Map<string, Uint8Array>();
const puts: { key: string; at: number }[] = [];
let bucket: ReturnType<typeof Bun.serve>;
function startBucket() {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
      if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
        const after = url.searchParams.get('start-after') ?? '';
        const found = [...objects.keys()].sort().filter((k) => k.startsWith(url.searchParams.get('prefix') ?? '') && k > after);
        const page = found.slice(0, 1000);
        return new Response(`<?xml version="1.0"?><ListBucketResult><Name>b</Name><IsTruncated>${found.length > page.length}</IsTruncated>${page.map((k) => `<Contents><Key>${k}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join('')}</ListBucketResult>`, { headers: { 'content-type': 'application/xml' } });
      }
      if (req.method === 'PUT') {
        objects.set(key, new Uint8Array(await req.arrayBuffer()));
        puts.push({ key, at: Date.now() });
        return new Response('', { headers: { etag: '"x"' } });
      }
      if (req.method === 'DELETE') {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      const body = objects.get(key);
      if (!body) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range') ?? '');
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
        return new Response(req.method === 'HEAD' ? null : body.subarray(start, end + 1), { status: 206, headers: { 'content-length': String(end - start + 1), 'content-range': `bytes ${start}-${end}/${body.length}` } });
      }
      return new Response(req.method === 'HEAD' ? null : body, { headers: { 'content-length': String(body.length) } });
    },
  });
}
const inBucket = (prefix: string) => [...objects.keys()].filter((k) => k.startsWith(prefix));

// ── Stand-in MEGA ──────────────────────────────────────────────────────
const e64 = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
const megaFiles = new Map<string, { cipher: Buffer; at: string }>();
/** Ranges starting at or after this offset get MEGA's bandwidth-limit answer. */
let megaLimitFrom = Infinity;
const megaRanges: number[] = [];
let mega: ReturnType<typeof Bun.serve>;
async function share(id: string, name: string, plain: Uint8Array) {
  const enc = encrypt(randomBytes(24));
  const parts: Buffer[] = [];
  enc.on('data', (d: Buffer) => parts.push(d));
  const done = new Promise((r) => enc.on('end', r));
  enc.end(Buffer.from(plain));
  await done;
  const key: Buffer = (enc as unknown as { key: Buffer }).key;
  const aesKey = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) aesKey[i] = key[i]! ^ key[16 + i]!;
  let attrs = Buffer.from(`MEGA${JSON.stringify({ n: name })}`);
  attrs = Buffer.concat([attrs, Buffer.alloc((16 - (attrs.length % 16)) % 16)]);
  const c = createCipheriv('aes-128-cbc', aesKey, Buffer.alloc(16));
  c.setAutoPadding(false);
  megaFiles.set(id, { cipher: Buffer.concat(parts), at: e64(Buffer.concat([c.update(attrs), c.final()])) });
  return `https://mega.nz/file/${id}#${e64(key)}`;
}

/** Largest amount of data under the media folder, and whether a whole received file ever landed there. */
function watchDisk() {
  let peak = 0;
  let sawPart = false;
  let on = true;
  const sizeOf = async (dir: string): Promise<number> => {
    let total = 0;
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) total += await sizeOf(p);
      else {
        if (e.name.endsWith('.part')) sawPart = true;
        total += (await stat(p).catch(() => ({ size: 0 }))).size;
      }
    }
    return total;
  };
  const loop = (async () => {
    while (on) {
      peak = Math.max(peak, await sizeOf(mediaRoot()));
      await Bun.sleep(50);
    }
  })();
  return async () => {
    on = false;
    await loop;
    return { peak, sawPart };
  };
}

beforeAll(async () => {
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  (env.streaming as { mediaRoot: string }).mediaRoot = path.join(work, 'media');
  (env.streaming as { defaultCountry: string }).defaultCountry = 'EG';
  (env.uploads as { chunkBytes: number }).chunkBytes = CHUNK;
  (env.uploads as { staging: string }).staging = 'storage';
  bucket = startBucket();
  Object.assign(env.storage as Record<string, string>, { bucket: 'b', region: 'us-east-1', endpoint: `http://127.0.0.1:${bucket.port}`, accessKeyId: 'k', secretAccessKey: 's', publicUrl: '' });
  setS3Client(null);
  mega = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/cs') {
        const [cmd] = (await req.json()) as Json[];
        const f = megaFiles.get(cmd!.p);
        if (cmd!.a !== 'g' || !f) return Response.json([-9]);
        return Response.json([{ s: f.cipher.length, at: f.at, ...(cmd!.g ? { g: `${url.origin}/dl/${cmd!.p}` } : {}) }]);
      }
      const m = /^\/dl\/([^/]+)\/(\d+)-(\d+)$/.exec(url.pathname);
      if (!m) return new Response('no', { status: 404 });
      megaRanges.push(Number(m[2]));
      if (Number(m[2]) >= megaLimitFrom) return new Response('', { status: 509, headers: { 'x-mega-time-left': '600' } });
      return new Response(megaFiles.get(m[1]!)!.cipher.subarray(Number(m[2]), Number(m[3]) + 1));
    },
  });
  setMegaApi(new API(false, { gateway: `http://127.0.0.1:${mega.port}/` }));
  mongo = await MongoMemoryServer.create({ instance: { args: ['--wiredTigerCacheSizeGB', '0.25'] } });
  await connectMongo(mongo.getUri('mangawy_staging_test'));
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
  expect((await api('POST', '/admin/import/rights', { reference: 'TEST', territories: ['WW'], expiresAt: new Date(Date.now() + 3e10).toISOString() })).status).toBe(200);
  startJobWorker({ concurrency: 1 });
}, 120_000);

afterAll(async () => {
  setMegaApi(null);
  await stopJobWorker();
  server?.close();
  mega?.stop(true);
  bucket?.stop(true);
  setS3Client(null);
  await disconnectMongo();
  await mongo?.stop();
  await rm(work, { recursive: true, force: true });
}, 60_000);

describe('videos kept in storage while they are converted', () => {
  test('auto: storage only for files the server disk cannot convert', async () => {
    (env.uploads as { staging: string }).staging = 'auto';
    try {
      expect(await chooseStaging(1024)).toBe('DISK');
      expect(await chooseStaging(Math.ceil((await freeBytes(mediaRoot())) / 2))).toBe('STORAGE');
    } finally {
      (env.uploads as { staging: string }).staging = 'storage';
    }
  });

  test('an upload goes to storage in chunks, is converted from there, and plays; the disk never holds it', async () => {
    const t = await addTitle('Staged Show', 1);
    const src = path.join(work, 'src', 'ep1.mp4');
    await generateTestSignal(src, { seconds: 24, hue: 60, audioLanguages: ['ja'] });
    const bytes = new Uint8Array(await readFile(src));
    await rm(src);
    const created = await api('POST', '/admin/import/uploads', { fileName: 'Staged Show - 01.mp4', sizeBytes: bytes.length, lastModified: 1, episodeId: t.ids[0] });
    expect(created.status).toBe(201);
    const id = created.body.upload.id as string;
    expect(created.body.upload.staging).toBe('STORAGE');
    const total = Math.ceil(bytes.length / CHUNK);
    expect(total).toBeGreaterThan(3);
    const disk = watchDisk();
    // Any order.
    for (let i = total - 1; i >= 0; i--) expect((await putChunk(id, i, bytes)).status).toBe(200);
    expect(inBucket(`media/_incoming/${id}/`).length).toBe(total);
    expect((await api('POST', `/admin/import/uploads/${id}/complete`)).status).toBe(200);
    // The smallest backlog: ffmpeg waits for every finished segment to be sent before it gets more input.
    process.env.UPLOAD_DISK_BACKLOG_BYTES = '1';
    try {
      await drainJobs(240_000);
    } finally {
      delete process.env.UPLOAD_DISK_BACKLOG_BYTES;
    }
    const { peak, sawPart } = await disk();

    const u = (await api('GET', `/admin/import/uploads/${id}`)).body;
    expect(u).toMatchObject({ status: 'READY', error: null, staging: 'STORAGE' });
    expect(u.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    // Each step's time is recorded, in order.
    const at = ['createdAt', 'uploadedAt', 'processingStartedAt', 'completedAt'].map((k) => Date.parse(u[k]));
    expect(at.every((x) => Number.isFinite(x))).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // The received file never touched the disk, and nothing is left there or in _incoming.
    expect(sawPart).toBe(false);
    expect(peak).toBeLessThan(bytes.length);
    expect(inBucket(`media/_incoming/${id}/`)).toEqual([]);
    expect((await readdir(mediaRoot(), { recursive: true })).filter((n) => /\.(m4s|m3u8|mp4|part)$/.test(n))).toEqual([]);
    // HLS only (the single-file MP4 needs disk), every segment in the bucket.
    const hls = inBucket('media/anime/').filter((k) => k.includes('/hls/'));
    expect(hls.some((k) => k.endsWith('/hls/master.m3u8'))).toBe(true);
    expect(hls.filter((k) => k.endsWith('.m4s')).length).toBeGreaterThanOrEqual(10);
    expect(inBucket('media/anime/').some((k) => k.includes('/mp4/'))).toBe(false);
    // Segments were sent while ffmpeg was still working: well before the init files,
    // which only go once ffmpeg has finished.
    const firstSegment = puts.find((p) => p.key.endsWith('.m4s'))!.at;
    const firstInit = puts.find((p) => /\/init[^/]*\.mp4$/.test(p.key))!.at;
    const early = puts.filter((p) => p.key.endsWith('.m4s') && p.at < firstInit - 300).length;
    console.log(`[staging] source ${bytes.length} B, disk peak ${peak} B, segments ${hls.filter((k) => k.endsWith('.m4s')).length}, sent during encoding ${early}, first ${firstInit - firstSegment} ms early`);
    expect(early).toBeGreaterThanOrEqual(2);

    const reg = await api('POST', '/auth/register', { username: 'staged_viewer', email: 'stagedviewer@example.com', password: 'correct-horse-7' }, '');
    const play = await api('POST', '/stream/sessions', { episodeId: t.ids[0] }, reg.body.accessToken);
    expect(play.status).toBe(201);
    const master = await (await fetch(play.body.source.url)).text();
    expect(master).toContain('#EXTM3U');
    // The H.264 source keeps its own 720p picture; only a 360p version is encoded next to it.
    expect(master).toContain('RESOLUTION=1280x720');
    expect(master).toContain('RESOLUTION=640x360');
    expect(master.match(/#EXT-X-STREAM-INF:/g)?.length).toBe(2);
  }, 300_000);

  test('a MEGA import is stored chunk by chunk and continues where it stopped', async () => {
    const t = await addTitle('Staged Mega', 1);
    const src = path.join(work, 'src', 'mega.mp4');
    await generateTestSignal(src, { seconds: 8, hue: 200, audioLanguages: ['ja'] });
    const plain = new Uint8Array(await readFile(src));
    const link = await share('StgMega1', 'Staged Mega - 01.mp4', plain);
    // MEGA's limit hits after the first two chunks.
    megaLimitFrom = 2 * CHUNK;
    const r = await api('POST', `/admin/import/episodes/${t.ids[0]}/mega`, { url: link });
    expect(r.status).toBe(202);
    expect(r.body.upload.staging).toBe('STORAGE');
    const id = r.body.upload.id as string;
    await drainJobs(60_000);
    const waiting = (await api('GET', `/admin/import/uploads/${id}`)).body;
    expect(waiting.status).toBe('UPLOADING');
    expect(waiting.resumeAt).not.toBeNull();
    const kept = inBucket(`media/_incoming/${id}/`).length;
    expect(kept).toBeGreaterThanOrEqual(1);

    megaLimitFrom = Infinity;
    megaRanges.length = 0;
    // MEGA's limit is over: it continues without anyone pressing anything.
    await BackgroundJob.updateOne({ 'payload.uploadId': id, status: 'QUEUED' }, { run_after: new Date() });
    await drainJobs(240_000);
    // Only the rest was downloaded again.
    expect(Math.min(...megaRanges)).toBe(kept * CHUNK);
    const u = (await api('GET', `/admin/import/uploads/${id}`)).body;
    expect(u).toMatchObject({ status: 'READY', error: null, source: 'MEGA', staging: 'STORAGE' });
    expect(u.sha256).toBe(createHash('sha256').update(plain).digest('hex'));
    expect(inBucket(`media/_incoming/${id}/`)).toEqual([]);
  }, 300_000);

  test('cancelling removes the chunks from storage; the cleanup job removes forgotten ones', async () => {
    const t = await addTitle('Staged Cancel', 1);
    const bytes = randomBytes(3 * CHUNK);
    const created = await api('POST', '/admin/import/uploads', { fileName: 'cancel.mp4', sizeBytes: bytes.length, lastModified: 2, episodeId: t.ids[0] });
    const id = created.body.upload.id as string;
    expect((await putChunk(id, 0, bytes)).status).toBe(200);
    expect(inBucket(`media/_incoming/${id}/`).length).toBe(1);
    expect((await api('DELETE', `/admin/import/uploads/${id}`)).status).toBe(200);
    expect(inBucket(`media/_incoming/${id}/`)).toEqual([]);

    objects.set(`media/_incoming/${crypto.randomUUID()}/000000`, new Uint8Array(10));
    const { enqueueJob } = await import('../infrastructure/queue/jobs');
    await enqueueJob('uploads.cleanup', {});
    await drainJobs(30_000);
    expect(inBucket('media/_incoming/')).toEqual([]);
  });

  test('a failed upload keeps its file for a few days, then the cleanup job deletes it', async () => {
    const t = await addTitle('Staged Failed', 1);
    const bytes = randomBytes(2 * CHUNK);
    const created = await api('POST', '/admin/import/uploads', { fileName: 'failed.mp4', sizeBytes: bytes.length, lastModified: 3, episodeId: t.ids[0] });
    const id = created.body.upload.id as string;
    expect((await putChunk(id, 0, bytes)).status).toBe(200);
    const { enqueueJob } = await import('../infrastructure/queue/jobs');
    // Failed today: kept for "Retry".
    await VideoUpload.updateOne({ _id: id }, { status: 'FAILED', error: 'boom' });
    await enqueueJob('uploads.cleanup', {});
    await drainJobs(30_000);
    expect(inBucket(`media/_incoming/${id}/`).length).toBe(1);
    // Failed four days ago: deleted.
    await VideoUpload.updateOne({ _id: id }, { $set: { updated_at: new Date(Date.now() - 4 * 86400_000) } }, { timestamps: false });
    await enqueueJob('uploads.cleanup', {});
    await drainJobs(30_000);
    expect(inBucket(`media/_incoming/${id}/`)).toEqual([]);
    const u = (await api('GET', `/admin/import/uploads/${id}`)).body;
    expect(u.status).toBe('EXPIRED');
    expect(u.error).toContain('boom');
  });

  test('uploading a video again deletes what only the older version had', async () => {
    const t = await addTitle('Staged Again', 1);
    const upload = async (n: number) => {
      const src = path.join(work, 'src', `again${n}.mp4`);
      await generateTestSignal(src, { seconds: 8, hue: 30 * n, audioLanguages: ['ja'] });
      const bytes = new Uint8Array(await readFile(src));
      await rm(src);
      const c = await api('POST', '/admin/import/uploads', { fileName: `Staged Again - 01 v${n}.mp4`, sizeBytes: bytes.length, lastModified: 10 + n, episodeId: t.ids[0], replaceExisting: n > 1 });
      expect(c.status).toBe(201);
      const id = c.body.upload.id as string;
      for (let i = 0; i < Math.ceil(bytes.length / CHUNK); i++) expect((await putChunk(id, i, bytes)).status).toBe(200);
      expect((await api('POST', `/admin/import/uploads/${id}/complete`)).status).toBe(200);
      await drainJobs(240_000);
      expect((await api('GET', `/admin/import/uploads/${id}`)).body).toMatchObject({ status: 'READY', error: null });
    };
    await upload(1);
    const folder = inBucket(`media/anime/${t.animeId}/`).find((k) => k.endsWith('/hls/master.m3u8'))!.replace(/master\.m3u8$/, '');
    const first = inBucket(folder);
    // What an older, longer version with another quality would have left.
    const stale = [`${folder}1080p/seg_00001.m4s`, `${folder}1080p/index.m3u8`, `${folder}360p/seg_09999.m4s`];
    for (const k of stale) objects.set(k, new Uint8Array(10));
    await upload(2);
    const after = inBucket(folder);
    for (const k of stale) expect(after).not.toContain(k);
    expect(after.sort()).toEqual(first.sort());
  }, 300_000);
});

describe('how an uploaded video is converted', () => {
  const ladder = [
    { height: 360, videoKbps: 800 },
    { height: 720, videoKbps: 2500 },
    { height: 1080, videoKbps: 5000 },
  ];
  const info = (o: Partial<ProbeResult>): ProbeResult => ({ durationSeconds: 1440, width: 1920, height: 1080, audioLanguages: ['ja'], videoCodec: 'h264', pixFmt: 'yuv420p', profile: 'High', bitrateKbps: 5000, ...o });
  const heights = (p: { encoded: { height: number }[]; copy: boolean }) => ({ encoded: p.encoded.map((r) => r.height), copy: p.copy });

  test('a light H.264 file is kept as it is, with a 360p version', () => {
    expect(heights(videoPlan(info({}), ladder, true))).toEqual({ encoded: [360], copy: true });
  });
  test('a heavy H.264 file is encoded smaller: its top quality and 360p, no 720p', () => {
    expect(heights(videoPlan(info({ bitrateKbps: 11700 }), ladder, true))).toEqual({ encoded: [360, 1080], copy: false });
    expect(heights(videoPlan(info({ height: 720, width: 1280, bitrateKbps: 9000 }), ladder, true))).toEqual({ encoded: [360, 720], copy: false });
  });
  test('UPLOAD_COPY_MAX_KBPS raises the limit; HEVC still gets every quality', () => {
    process.env.UPLOAD_COPY_MAX_KBPS = '20000';
    try {
      expect(heights(videoPlan(info({ bitrateKbps: 11700 }), ladder, true))).toEqual({ encoded: [360], copy: true });
    } finally {
      delete process.env.UPLOAD_COPY_MAX_KBPS;
    }
    expect(heights(videoPlan(info({ videoCodec: 'hevc' }), ladder, true))).toEqual({ encoded: [360, 720, 1080], copy: false });
  });
});
