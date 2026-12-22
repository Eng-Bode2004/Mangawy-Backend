// Import from MEGA against a stand-in MEGA server that speaks MEGA's API
// (file attributes, encrypted download, error codes, bandwidth limit), with the
// real megajs client doing the decryption. Requires ffmpeg.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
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
import { VideoUpload } from '../Modules/Media_Services/Models';
import { parseMegaLink, setMegaApi } from '../Modules/Media_Services/Services/megaImport';
import { generateTestSignal } from '../Modules/Media_Services/Services/packager';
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
// Not a dot-folder: playback refuses to serve files from those.
const work = path.resolve('tmp/test-mega-import');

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
/** Lets the wait for MEGA's limit be over now. */
const waitIsOver = async (uploadId: string) => {
  expect((await BackgroundJob.updateOne({ 'payload.uploadId': uploadId, type: 'upload.fetch_mega', status: 'QUEUED' }, { run_after: new Date() })).modifiedCount).toBe(1);
};
const detail = async (animeId: string) => (await api('GET', `/admin/catalog/anime/${animeId}`)).body.seasons[0].episodes as Json[];

// ── Stand-in MEGA ──────────────────────────────────────────────────────
const e64 = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
const files = new Map<string, { cipher: Buffer; at: string }>();
let mode: 'ok' | 'quota' | 'gone' = 'ok';
let downloads = 0;
let mega: ReturnType<typeof Bun.serve>;

/** Encrypts a file the way MEGA stores it and returns its share link. */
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
  files.set(id, { cipher: Buffer.concat(parts), at: e64(Buffer.concat([c.update(attrs), c.final()])) });
  return `https://mega.nz/file/${id}#${e64(key)}`;
}

beforeAll(async () => {
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  (env.streaming as { mediaRoot: string }).mediaRoot = path.join(work, 'media');
  (env.streaming as { defaultCountry: string }).defaultCountry = 'EG';
  mega = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/cs') {
        const [cmd] = (await req.json()) as Json[];
        const f = files.get(cmd!.p);
        if (cmd!.a !== 'g' || !f || mode === 'gone') return Response.json([-9]);
        return Response.json([{ s: f.cipher.length, at: f.at, ...(cmd!.g ? { g: `${url.origin}/dl/${cmd!.p}` } : {}) }]);
      }
      const m = /^\/dl\/([^/]+)\/(\d+)-(\d+)$/.exec(url.pathname);
      if (!m) return new Response('no', { status: 404 });
      if (mode === 'quota') return new Response('', { status: 509, headers: { 'x-mega-time-left': '1800' } });
      downloads++;
      return new Response(files.get(m[1]!)!.cipher.subarray(Number(m[2]), Number(m[3]) + 1));
    },
  });
  setMegaApi(new API(false, { gateway: `http://127.0.0.1:${mega.port}/` }));
  mongo = await MongoMemoryServer.create({ instance: { args: ['--wiredTigerCacheSizeGB', '0.25'] } });
  await connectMongo(mongo.getUri('mangawy_mega_test'));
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
  await disconnectMongo();
  await mongo?.stop();
  await rm(work, { recursive: true, force: true });
});

describe('MEGA links', () => {
  const key = 'A'.repeat(43);
  test('file, embed and old links are accepted; folders and keyless links are explained', () => {
    expect(parseMegaLink(`https://mega.nz/file/AbCd1234#${key}`).url).toBe(`https://mega.nz/file/AbCd1234#${key}`);
    expect(parseMegaLink(`mega.nz/embed/AbCd1234#${key}`).fileId).toBe('AbCd1234');
    expect(parseMegaLink(`https://mega.nz/embed/AbCd1234#!${key}`).key).toBe(key);
    expect(parseMegaLink(`https://mega.co.nz/#!AbCd1234!${key}`).fileId).toBe('AbCd1234');
    const msg = (u: string) => {
      try {
        parseMegaLink(u);
        return 'accepted';
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(msg(`https://mega.nz/folder/AbCd1234#${key}`)).toContain('folder');
    expect(msg('https://mega.nz/file/AbCd1234')).toContain('no key');
    expect(msg(`https://mega.nz/file/AbCd1234#${key.slice(5)}`)).toContain('incomplete');
    expect(msg(`https://example.com/file/AbCd1234#${key}`)).toContain('not a MEGA link');
  });
});

describe('Import from MEGA', () => {
  test('downloads, decrypts and processes the file like an upload, then it plays', async () => {
    const t = await addTitle('Mega Show', 2);
    const src = path.join(work, 'ep1.mp4');
    await generateTestSignal(src, { seconds: 3, hue: 30, audioLanguages: ['ja'] });
    const link = await share('Ep1File1', 'Mega Show - 01.mp4', await readFile(src));

    const r = await api('POST', `/admin/import/episodes/${t.ids[0]}/mega`, { url: link });
    expect(r.status).toBe(202);
    expect(r.body.upload).toMatchObject({ source: 'MEGA', fileName: 'Mega Show - 01.mp4', status: 'UPLOADING' });
    expect(JSON.stringify(r.body)).not.toContain(link.split('#')[1]!);
    // Busy (downloading or already processing: the stand-in MEGA is fast).
    expect((await detail(t.animeId))[0]).toMatchObject({ videoState: 'PROCESSING', upload: { source: 'MEGA', fileName: 'Mega Show - 01.mp4' } });
    await drainJobs(120_000);

    const u = (await api('GET', `/admin/import/uploads/${r.body.upload.id}`)).body;
    expect(u).toMatchObject({ status: 'READY', error: null, source: 'MEGA' });
    expect((await detail(t.animeId)).map((e) => e.videoState)).toEqual(['READY', 'MISSING_VIDEO']);
    // The key opens the file: it is in no API answer and not in the audit log.
    const audit = (await api('GET', '/admin/audit?action=uploads.mega_import&limit=10')).body.items as Json[];
    expect(audit.length).toBe(1);
    expect(JSON.stringify(audit)).not.toContain(link.split('#')[1]!);

    const reg = await api('POST', '/auth/register', { username: 'mega_viewer', email: 'megaviewer@example.com', password: 'correct-horse-7' }, '');
    const play = await api('POST', '/stream/sessions', { episodeId: t.ids[0] }, reg.body.accessToken);
    expect(play.status).toBe(201);
    expect(await (await fetch(play.body.source.url)).text()).toContain('#EXTM3U');

    // The same file again is recognised as already this episode's video.
    const again = await api('POST', `/admin/import/episodes/${t.ids[0]}/mega`, { url: link, replaceExisting: true });
    expect(again.status).toBe(202);
    await drainJobs(120_000);
    expect((await api('GET', `/admin/import/uploads/${again.body.upload.id}`)).body.status).toBe('DUPLICATE');
  }, 240_000);

  test('MEGA problems are said plainly, and the import waits for the download limit by itself', async () => {
    const t = await addTitle('Mega Trouble', 1);
    const src = path.join(work, 'ep2.mp4');
    await generateTestSignal(src, { seconds: 2, hue: 140, audioLanguages: ['ja'] });
    const link = await share('Ep2File2', 'trouble.mkv', await readFile(src));

    // Wrong key: refused at once, nothing registered.
    const wrongKey = `${link.split('#')[0]}#${'B'.repeat(43)}`;
    const bad = await api('POST', `/admin/import/episodes/${t.ids[0]}/mega`, { url: wrongKey });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toContain('key');
    mode = 'gone';
    expect((await api('POST', `/admin/import/episodes/${t.ids[0]}/mega`, { url: link })).body.error.message).toContain('does not exist');
    mode = 'ok';
    // Not a video.
    const notVideo = await share('TxtFile3', 'notes.txt', new TextEncoder().encode('hello'));
    expect((await api('POST', `/admin/import/episodes/${t.ids[0]}/mega`, { url: notVideo })).status).toBe(400);
    expect(await VideoUpload.countDocuments({ 'match.episode_id': t.ids[0] })).toBe(0);

    // Bandwidth limit while downloading: it waits, and says until when.
    mode = 'quota';
    const r = await api('POST', `/admin/import/episodes/${t.ids[0]}/mega`, { url: link });
    expect(r.status).toBe(202);
    await drainJobs(60_000);
    const id = r.body.upload.id as string;
    const waiting = (await api('GET', `/admin/import/uploads/${id}`)).body;
    expect(waiting.status).toBe('UPLOADING');
    expect(waiting.error).toContain('continues by itself');
    const minutes = (new Date(waiting.resumeAt).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(29);
    expect(minutes).toBeLessThan(32);
    expect((await detail(t.animeId))[0]).toMatchObject({ videoState: 'PROCESSING', uploadError: waiting.error, upload: { resumeAt: waiting.resumeAt } });
    // Waiting is not a failed attempt.
    expect(await BackgroundJob.findOne({ 'payload.uploadId': id }).lean()).toMatchObject({ status: 'QUEUED', attempts: 0 });

    // The limit is over: it downloads without anyone pressing anything.
    mode = 'ok';
    const before = downloads;
    await waitIsOver(id);
    await drainJobs(120_000);
    expect(downloads).toBeGreaterThan(before);
    expect((await api('GET', `/admin/import/uploads/${r.body.upload.id}`)).body).toMatchObject({ status: 'READY', error: null, resumeAt: null });
  }, 240_000);

  test('an import that never gets past the limit stops, and a cancelled one does not come back', async () => {
    const t = await addTitle('Mega Limit', 2);
    const src = path.join(work, 'ep3.mp4');
    await generateTestSignal(src, { seconds: 2, hue: 220, audioLanguages: ['ja'] });
    const link = await share('Ep3File3', 'limit.mp4', await readFile(src));
    mode = 'quota';
    const start = async (episode: string) => {
      const r = await api('POST', `/admin/import/episodes/${episode}/mega`, { url: link });
      expect(r.status).toBe(202);
      await drainJobs(60_000);
      return r.body.upload.id as string;
    };
    const get = async (id: string) => (await api('GET', `/admin/import/uploads/${id}`)).body;
    const stuck = await start(t.ids[0]!);
    for (let n = 0; n < 2; n++) {
      await waitIsOver(stuck);
      await drainJobs(60_000);
      expect((await get(stuck)).status).toBe('UPLOADING');
    }
    await waitIsOver(stuck);
    await drainJobs(60_000);
    const failed = await get(stuck);
    expect(failed).toMatchObject({ status: 'FAILED', resumeAt: null });
    expect(failed.error).toContain('Upload the video from your computer');

    const cancelled = await start(t.ids[1]!);
    expect((await api('DELETE', `/admin/import/uploads/${cancelled}`)).status).toBe(200);
    mode = 'ok';
    const before = downloads;
    await waitIsOver(cancelled);
    await drainJobs(60_000);
    expect(downloads).toBe(before);
    expect((await get(cancelled)).status).toBe('CANCELLED');

    // Retry by hand still works after it gave up.
    expect((await api('POST', `/admin/import/uploads/${stuck}/retry`)).status).toBe(200);
    await drainJobs(120_000);
    expect((await get(stuck)).status).toBe('READY');
  }, 240_000);

  test('only admins can import', async () => {
    const t = await addTitle('Mega Locked', 1);
    expect((await api('POST', `/admin/import/episodes/${t.ids[0]}/mega`, { url: 'https://mega.nz/file/AbCd1234#x' }, '')).status).toBe(401);
  });
});
