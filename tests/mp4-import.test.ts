// "Upload MP4" (an episode's video from a direct link) against a stand-in
// website that can drop the connection, ignore ranges or refuse. Requires ffmpeg.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../config/env';
import { AppError } from '../common/errors';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { BackgroundJob, drainJobs, startJobWorker, stopJobWorker } from '../infrastructure/queue/jobs';
import { initIdentity, type ExternalIdentity, type OAuthVerifier } from '../Modules/Identity_Services';
import { initStreaming } from '../Modules/streaming';
import { VideoUpload } from '../Modules/Media_Services/Models';
import { parseMp4Link } from '../Modules/Media_Services/Services/mp4Import';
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
const work = path.resolve('tmp/test-mp4-import');
const CHUNK = 16 * 1024;

async function api(method: string, p: string, body?: unknown, auth = token): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api/v1${p}`, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}
async function addTitle(title: string, episodes = 1) {
  const a = await api('POST', '/admin/catalog/anime', { title, format: 'TV', status: 'FINISHED', is_published: true });
  const animeId = a.body.anime._id as string;
  const s = await api('POST', `/admin/catalog/anime/${animeId}/seasons`, { season_number: 1 });
  const ids: string[] = [];
  for (let n = 1; n <= episodes; n++) ids.push((await api('POST', `/admin/catalog/seasons/${s.body._id}/episodes`, { episode_number: n, is_published: true })).body._id);
  return { animeId, ids };
}
const detail = async (animeId: string) => (await api('GET', `/admin/catalog/anime/${animeId}`)).body.seasons[0].episodes as Json[];
const get = async (id: string) => (await api('GET', `/admin/import/uploads/${id}`)).body;
const start = (episode: string, url: string, more: Json = {}) => api('POST', `/admin/import/episodes/${episode}/mp4`, { url, ...more });

// ── Stand-in website ───────────────────────────────────────────────────
let site: ReturnType<typeof Bun.serve>;
const videos = new Map<string, Buffer>();
const site_ = { mode: 'ok' as 'ok' | 'noRanges' | 'forbidden' | 'busy', /** Break off this many answers after `dropAfter` bytes. */ drops: 0, dropAfter: 0, starts: [] as number[], agents: new Set<string>() };
const link = (name: string, query = '') => `http://127.0.0.1:${site.port}/Video/11950/${name}${query}`;

async function video(name: string, hue: number) {
  const src = path.join(work, name);
  await generateTestSignal(src, { seconds: 3, hue, audioLanguages: ['ja'] });
  const b = await readFile(src);
  expect(b.length).toBeGreaterThan(CHUNK * 3);
  videos.set(`/Video/11950/${name}`, b);
}

function serve(req: Request) {
  const url = new URL(req.url);
  if (url.pathname === '/page') return new Response('<!doctype html><html><body>Watch here</body></html>', { headers: { 'content-type': 'text/html' } });
  if (url.pathname === '/song.mp4') return new Response(Buffer.from(`ID3${'x'.repeat(500)}`));
  const b = videos.get(url.pathname);
  if (!b) return new Response('no', { status: 404 });
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range') ?? '')!;
  const checking = range[2] === '63';
  site_.agents.add(req.headers.get('user-agent') ?? '');
  if (site_.mode === 'forbidden') return new Response('', { status: 403 });
  if (site_.mode === 'busy' && !checking) return new Response('', { status: 503 });
  if (!checking) site_.starts.push(Number(range[1]));
  const whole = site_.mode === 'noRanges';
  const from = whole ? 0 : Number(range[1]);
  const part = b.subarray(from, whole || !range[2] ? b.length : Number(range[2]) + 1);
  const headers = { 'content-type': 'video/mp4', etag: '"v1"', 'content-length': String(part.length), ...(whole ? {} : { 'content-range': `bytes ${from}-${from + part.length - 1}/${b.length}` }) };
  if (!checking && site_.drops > 0) {
    site_.drops--;
    let sent = false;
    return new Response(
      new ReadableStream({
        async pull(c) {
          if (sent) {
            await Bun.sleep(150);
            c.error(new Error('dropped'));
            return;
          }
          sent = true;
          c.enqueue(part.subarray(0, site_.dropAfter));
        },
      }),
      { status: whole ? 200 : 206, headers },
    );
  }
  return new Response(part, { status: whole ? 200 : 206, headers });
}

beforeAll(async () => {
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  (env.streaming as { mediaRoot: string }).mediaRoot = path.join(work, 'media');
  (env.streaming as { defaultCountry: string }).defaultCountry = 'EG';
  (env.uploads as { chunkBytes: number }).chunkBytes = CHUNK;
  site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: serve, error: () => new Response('', { status: 500 }) });
  mongo = await MongoMemoryServer.create({ instance: { args: ['--wiredTigerCacheSizeGB', '0.25'] } });
  await connectMongo(mongo.getUri('mangawy_mp4_test'));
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
  await stopJobWorker();
  server?.close();
  site?.stop(true);
  await disconnectMongo();
  await mongo?.stop();
  await rm(work, { recursive: true, force: true });
});
beforeEach(() => {
  Object.assign(site_, { mode: 'ok', drops: 0, dropAfter: 0, starts: [] });
});

test('links: direct http(s) files are accepted, others are explained', () => {
  expect(parseMp4Link(' https://videos.example.com/Video/11950/12SD.mp4 ').toString()).toBe('https://videos.example.com/Video/11950/12SD.mp4');
  expect(parseMp4Link('videos.example.com/a.mp4?token=1#t=5').toString()).toBe('https://videos.example.com/a.mp4?token=1');
  const msg = (l: string) => {
    try {
      parseMp4Link(l);
      return '';
    } catch (e) {
      return (e as Error).message;
    }
  };
  expect(msg('ftp://example.com/a.mp4')).toContain('https://');
  expect(msg('file:///etc/passwd')).toContain('https://');
  expect(msg('https://me:secret@example.com/a.mp4')).toContain('password');
  expect(msg('https://mega.nz/file/AbCd1234#x')).toContain('From MEGA');
  expect(msg('https://example.com/live/index.m3u8')).toContain('Add link');
});

describe('Upload MP4', () => {
  test('downloads and processes the file like an upload, then it plays', async () => {
    const t = await addTitle('Link Show', 2);
    await video('12SD.mp4', 30);
    const r = await start(t.ids[0]!, link('12SD.mp4', '?token=very-secret'));
    expect(r.status).toBe(202);
    expect(r.body.upload).toMatchObject({ source: 'MP4', fileName: '12SD.mp4', sizeBytes: videos.get('/Video/11950/12SD.mp4')!.length });
    expect((await detail(t.animeId))[0]).toMatchObject({ videoState: 'PROCESSING', upload: { source: 'MP4', fileName: '12SD.mp4' } });
    await drainJobs(60_000);
    const u = await get(r.body.upload.id);
    expect(u).toMatchObject({ status: 'READY', error: null, source: 'MP4' });
    expect(u.sha256).toBe(new Bun.CryptoHasher('sha256').update(videos.get('/Video/11950/12SD.mp4')!).digest('hex'));
    expect((await detail(t.animeId)).map((e) => e.videoState)).toEqual(['READY', 'MISSING_VIDEO']);
    expect([...site_.agents]).toEqual(['MangawyStreaming/1.0']);

    // The link may carry a secret: it is in no answer and not in the audit log.
    const audit = (await api('GET', '/admin/audit?action=uploads.mp4_import&limit=10')).body.items as Json[];
    expect(audit.length).toBe(1);
    expect(JSON.stringify([audit, u, r.body, await detail(t.animeId)])).not.toContain('very-secret');

    const reg = await api('POST', '/auth/register', { username: 'mp4_viewer', email: 'mp4viewer@example.com', password: 'correct-horse-7' }, '');
    const play = await api('POST', '/stream/sessions', { episodeId: t.ids[0] }, reg.body.accessToken);
    expect(play.status).toBe(201);
    expect(await (await fetch(play.body.source.url)).text()).toContain('#EXTM3U');
  }, 120_000);

  test('a dropped connection goes on where it stopped, or starts over when the site cannot', async () => {
    const t = await addTitle('Dropped', 2);
    await video('drop.mp4', 140);
    Object.assign(site_, { drops: 2, dropAfter: CHUNK + 1000 });
    const r = await start(t.ids[0]!, link('drop.mp4'));
    await drainJobs(60_000);
    expect(await get(r.body.upload.id)).toMatchObject({ status: 'READY', error: null });
    expect(site_.starts).toEqual([0, CHUNK, CHUNK * 2]);

    await video('whole.mp4', 200);
    Object.assign(site_, { mode: 'noRanges', drops: 1, dropAfter: CHUNK + 1000, starts: [] });
    const w = await start(t.ids[1]!, link('whole.mp4'));
    const id = w.body.upload.id as string;
    await drainJobs(20_000);
    expect(await get(id)).toMatchObject({ status: 'UPLOADING', bytesReceived: CHUNK });
    expect((await get(id)).error).toContain('tried again');
    await BackgroundJob.updateOne({ 'payload.uploadId': id, type: 'upload.fetch_mp4' }, { run_after: new Date() });
    await drainJobs(60_000);
    const done = await get(id);
    expect(done).toMatchObject({ status: 'READY', error: null });
    expect(done.sha256).toBe(new Bun.CryptoHasher('sha256').update(videos.get('/Video/11950/whole.mp4')!).digest('hex'));
  }, 180_000);

  test('wrong links are refused at once, in plain words', async () => {
    const t = await addTitle('Wrong Links');
    const say = async (url: string) => {
      const r = await start(t.ids[0]!, url);
      expect(r.status).toBe(400);
      return r.body.error.message as string;
    };
    const root = `http://127.0.0.1:${site.port}`;
    expect(await say(`${root}/page`)).toContain('web page');
    expect(await say(`${root}/song.mp4`)).toContain('not an MP4');
    expect(await say(`${root}/gone.mp4`)).toContain('no file');
    videos.set('/Video/11950/refused.mp4', Buffer.from('\0\0\0\x20ftypisom'));
    site_.mode = 'forbidden';
    expect(await say(link('refused.mp4'))).toContain('refused');
    expect(await say('http://127.0.0.1:1/a.mp4')).toContain('could not be reached');
    expect(await VideoUpload.countDocuments({ 'match.episode_id': t.ids[0] })).toBe(0);
    expect((await api('POST', `/admin/import/episodes/${t.ids[0]}/mp4`, { url: link('12SD.mp4') }, '')).status).toBe(401);
  }, 60_000);

  test('the link can be changed while it downloads; a wrong new one changes nothing', async () => {
    const t = await addTitle('Changed Link');
    videos.set('/Video/11950/wrong.mp4', Buffer.concat([Buffer.from('\0\0\0\x20ftypisom'), Buffer.alloc(CHUNK * 4)]));
    await video('right.mp4', 320);
    await stopJobWorker();
    const first = (await start(t.ids[0]!, link('wrong.mp4'))).body.upload.id as string;
    expect((await start(t.ids[0]!, link('nothing.mp4'))).status).toBe(400);
    expect((await get(first)).status).toBe('UPLOADING');
    const second = (await start(t.ids[0]!, link('right.mp4'))).body.upload.id as string;
    expect(second).not.toBe(first);
    expect((await get(first)).status).toBe('CANCELLED');
    expect((await detail(t.animeId))[0]).toMatchObject({ uploadId: second, upload: { fileName: 'right.mp4' } });

    // A fresh link to the same file goes on with the same upload, at once even if it waits for its next try.
    await BackgroundJob.updateOne({ 'payload.uploadId': second }, { run_after: new Date(Date.now() + 3_600_000) });
    const again = await start(t.ids[0]!, link('right.mp4', '?token=fresh'));
    expect(again.body).toMatchObject({ resumed: true, upload: { id: second } });
    expect((await VideoUpload.findById(second).lean())!.remote_source!.url).toContain('token=fresh');
    startJobWorker({ concurrency: 1 });
    await drainJobs(60_000);
    expect(await get(second)).toMatchObject({ status: 'READY', error: null });
    expect((await get(first)).status).toBe('CANCELLED');
  }, 120_000);

  test('a link that stops working fails, Retry works, and a cancelled import stays cancelled', async () => {
    const t = await addTitle('Expiring', 2);
    await video('expire.mp4', 260);
    await stopJobWorker();
    const r = await start(t.ids[0]!, link('expire.mp4'));
    const c = await start(t.ids[1]!, link('expire.mp4'));
    expect([r.status, c.status]).toEqual([202, 202]);
    expect((await api('DELETE', `/admin/import/uploads/${c.body.upload.id}`)).status).toBe(200);
    site_.mode = 'forbidden';
    startJobWorker({ concurrency: 1 });
    await drainJobs(20_000);
    expect(await get(r.body.upload.id)).toMatchObject({ status: 'FAILED' });
    expect((await get(r.body.upload.id)).error).toContain('expired');
    expect((await get(c.body.upload.id)).status).toBe('CANCELLED');
    site_.mode = 'ok';
    expect((await api('POST', `/admin/import/uploads/${r.body.upload.id}/retry`)).status).toBe(200);
    await drainJobs(60_000);
    expect(await get(r.body.upload.id)).toMatchObject({ status: 'READY', error: null });
  }, 120_000);
});
