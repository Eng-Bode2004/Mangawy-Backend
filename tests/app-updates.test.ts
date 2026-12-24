// App updates: an admin uploads an APK, phones ask whether they need it and download it.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../config/env';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { AppRelease } from '../Modules/App_Services/Models';
import { PART_BYTES } from '../Modules/App_Services/Services/releases';
import { initIdentity } from '../Modules/Identity_Services';
import { setS3Client } from '../Modules/Media_Services/Services/storage';
import { initStreaming } from '../Modules/streaming';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';

type Json = Record<string, any>;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let boss = '';
let fan = '';
const mailer = new MemoryMailer();
const work = path.resolve('.test-app');

async function api(method: string, p: string, body?: unknown, token = boss, headers: Record<string, string> = {}): Promise<{ status: number; body: Json }> {
  const raw = body instanceof Uint8Array;
  const res = await fetch(`${base}/api/v1${p}`, {
    method,
    headers: { 'content-type': raw ? 'application/octet-stream' : 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

// ── A small APK, made the way Android's tools make one ──────────────────

const u16 = (...n: number[]) => Buffer.from(new Uint16Array(n).buffer);
const u32 = (...n: number[]) => Buffer.from(new Uint32Array(n).buffer);
const sized = (b: Buffer) => Buffer.concat([u32(b.length), b]);

function manifestXml(o: { pkg: string; build: number; version: string; minSdk: number; debuggable: boolean; utf8: boolean }) {
  // The first four are known by their Android ids, as in a real manifest.
  const texts = ['versionCode', 'versionName', 'minSdkVersion', 'debuggable', 'package', 'manifest', 'uses-sdk', 'application', o.pkg, o.version];
  const at = (s: string) => texts.indexOf(s);
  const bodies = texts.map((s) => (o.utf8 ? Buffer.concat([Buffer.from([s.length, Buffer.byteLength(s)]), Buffer.from(s), Buffer.alloc(1)]) : Buffer.concat([u16(s.length), Buffer.from(s, 'utf16le'), u16(0)])));
  let used = 0;
  const offsets = bodies.map((b) => (used += b.length) - b.length);
  const pool = Buffer.concat(bodies);
  const poolStart = 28 + texts.length * 4;
  const pad = Buffer.alloc((4 - (pool.length % 4)) % 4);
  const strings = Buffer.concat([u16(0x0001, 28), u32(poolStart + pool.length + pad.length, texts.length, 0, o.utf8 ? 0x100 : 0, poolStart, 0), u32(...offsets), pool, pad]);
  const ids = Buffer.concat([u16(0x0180, 8), u32(8 + 16, 0x0101021b, 0x0101021c, 0x0101020c, 0x0101000f)]);
  const none = 0xffffffff;
  const attribute = (name: string, value: string | number) => {
    const text = typeof value === 'string';
    return Buffer.concat([u32(none, at(name), text ? at(value) : none), u16(8), Buffer.from([0, text ? 0x03 : 0x10]), u32(text ? at(value) : value)]);
  };
  const element = (tag: string, ...attributes: Buffer[]) => Buffer.concat([u16(0x0102, 16), u32(36 + attributes.length * 20, 1, none, none, at(tag)), u16(20, 20, attributes.length, 0, 0, 0), ...attributes]);
  const body = Buffer.concat([
    strings,
    ids,
    element('manifest', attribute('versionCode', o.build), attribute('versionName', o.version), attribute('package', o.pkg)),
    element('uses-sdk', attribute('minSdkVersion', o.minSdk)),
    element('application', ...(o.debuggable ? [attribute('debuggable', 0xffffffff)] : [])),
  ]);
  return Buffer.concat([u16(0x0003, 8), u32(8 + body.length), body]);
}

function apk(over: Partial<{ pkg: string; build: number; version: string; minSdk: number; debuggable: boolean; utf8: boolean; key: string | null; abis: string[]; size: number }> = {}) {
  const o = { pkg: 'com.mangawy.mangawy', build: 2, version: '1.1.0', minSdk: 24, debuggable: false, utf8: true, key: 'release key', abis: ['arm64-v8a', 'armeabi-v7a', 'x86_64'], size: 1000, ...over };
  const files: [string, Buffer, boolean][] = [['AndroidManifest.xml', manifestXml(o), true], ...o.abis.map((a): [string, Buffer, boolean] => [`lib/${a}/libapp.so`, Buffer.alloc(10, 1), false])];
  // Filler that differs all over, so a part in the wrong place would show.
  files.push(['assets/data', Buffer.from(Array.from({ length: o.size }, (_, i) => (i * 31 + (i >> 8) * 7 + (i >> 16)) & 255)), false]);
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data, packed] of files) {
    const stored = packed ? deflateRawSync(data) : data;
    const shared = Buffer.concat([u16(20, 0, packed ? 8 : 0, 0, 0), u32(crc32(data), stored.length, data.length), u16(name.length)]);
    const entry = Buffer.concat([u32(0x04034b50), shared, u16(4), Buffer.from(name), Buffer.alloc(4), stored]);
    central.push(Buffer.concat([u32(0x02014b50), u16(20), shared, u16(0, 0, 0, 0), u32(0, offset), Buffer.from(name)]));
    local.push(entry);
    offset += entry.length;
  }
  let signing = Buffer.alloc(0);
  if (o.key) {
    const signedData = Buffer.concat([sized(sized(Buffer.from('digest'))), sized(sized(Buffer.from(o.key))), sized(Buffer.alloc(0))]);
    const signers = sized(sized(Buffer.concat([sized(signedData), sized(Buffer.alloc(0)), sized(Buffer.alloc(0))])));
    const u64 = (n: number) => u32(n, 0);
    const pair = (id: number, v: Buffer) => Buffer.concat([u64(4 + v.length), u32(id), v]);
    const pairs = Buffer.concat([pair(0x42726577, Buffer.alloc(9)), pair(0x7109871a, signers)]);
    signing = Buffer.concat([u64(pairs.length + 24), pairs, u64(pairs.length + 24), Buffer.from('APK Sig Block 42')]);
  }
  const list = Buffer.concat(central);
  return new Uint8Array(Buffer.concat([...local, signing, list, u32(0x06054b50), u16(0, 0, files.length, files.length), u32(list.length, offset + signing.length), u16(0)]));
}

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const start = (file: Uint8Array, key = sha(file)) => api('POST', '/admin/app-releases', { fileName: 'Mangawy.apk', sizeBytes: file.length, fileKey: key });
const sendPart = (id: string, file: Uint8Array, i: number, bytes = file.slice(i * PART_BYTES, (i + 1) * PART_BYTES)) => api('PUT', `/admin/app-releases/${id}/parts/${i}`, bytes, boss, { 'x-chunk-sha256': sha(bytes) });
async function upload(file: Uint8Array) {
  const { id, have } = (await start(file)).body;
  for (let i = 0; i * PART_BYTES < file.length; i++) if (!have.includes(i)) expect((await sendPart(id, file, i)).status).toBe(204);
  return api('POST', `/admin/app-releases/${id}/finish`);
}
const publish = async (o: Parameters<typeof apk>[0], body: Json = {}) => {
  const up = await upload(apk(o));
  expect(up.status).toBe(200);
  return (await api('PATCH', `/admin/app-releases/${up.body.id}`, { publish: true, ...body })).body;
};
const ask = async (build: number, sdk = 34) => (await api('GET', `/app/update?build=${build}&sdk=${sdk}`, undefined, '')).body.update;
const files = async () => ((await readdir(path.join(work, 'app-releases'), { recursive: true, withFileTypes: true }).catch(() => [])) as { isFile(): boolean }[]).filter((f) => f.isFile()).length;

beforeAll(async () => {
  await mkdir(work, { recursive: true });
  (env.streaming as { mediaRoot: string }).mediaRoot = work;
  (env.storage as { bucket: string }).bucket = '';
  mongo = await MongoMemoryServer.create({ instance: { args: ['--wiredTigerCacheSizeGB', '0.25'] } });
  await connectMongo(mongo.getUri('mangawy_app_test'));
  await initIdentity();
  expect(await initStreaming()).toEqual([]);
  const app = createApp({ mailer, oauth: { verify: async () => { throw new Error('not used'); } } });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  await api('POST', '/auth/register', { username: 'app_boss', email: 'app_boss@example.com', password: 'correct-horse-1' }, '');
  await initIdentity({ bootstrapAdminEmail: 'app_boss@example.com' });
  const step1 = await api('POST', '/admin/auth/login', { email: 'app_boss@example.com', password: 'correct-horse-1' }, '');
  boss = (await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code: mailer.last('ADMIN_LOGIN')!.code }, '')).body.accessToken;
  fan = (await api('POST', '/auth/register', { username: 'app_fan', email: 'app_fan@example.com', password: 'correct-horse-9' }, '')).body.accessToken;
  expect([typeof boss, typeof fan]).toEqual(['string', 'string']);
}, 120_000);

afterAll(async () => {
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
  await rm(work, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const r of await AppRelease.find().lean()) await api('DELETE', `/admin/app-releases/${r._id}`);
});

describe('app updates', () => {
  test('only an admin puts one out, and phones see it only once it is published', async () => {
    expect((await api('GET', '/admin/app-releases', undefined, fan)).status).toBe(403);
    expect((await api('POST', '/admin/app-releases', { fileName: 'a.apk', sizeBytes: 5, fileKey: 'k' }, '')).status).toBe(401);
    expect((await api('POST', '/admin/app-releases', { fileName: 'a.zip', sizeBytes: 5, fileKey: 'k' })).status).toBe(400);
    expect(await ask(1)).toBeNull();
    expect((await api('GET', '/app/download', undefined, '')).status).toBe(404);

    const up = (await upload(apk())).body;
    expect(up).toMatchObject({ status: 'READY', version: '1.1.0', build: 2, minSdk: 24, forced: false, publishedAt: null });
    expect(await ask(1)).toBeNull();
    const out = await api('PATCH', `/admin/app-releases/${up.id}`, { publish: true, notes: 'Faster', notesAr: 'أسرع' });
    expect(out.body).toMatchObject({ status: 'PUBLISHED', notes: 'Faster', notesAr: 'أسرع' });
    expect(await ask(1)).toMatchObject({ version: '1.1.0', build: 2, forced: false, notes: 'Faster', notesAr: 'أسرع', url: out.body.url });
    expect(await ask(2)).toBeNull(); // Has it already.
    expect(await ask(1, 23)).toBeNull(); // Android 6 cannot install it.
    expect((await api('GET', '/app/update', undefined, '')).status).toBe(400);
  });

  test('a forced one stays forced for phones that skipped it, also after a later optional one', async () => {
    await publish({ build: 2 });
    const two = await publish({ build: 3, version: '1.2.0', utf8: false }, { forced: true });
    await publish({ build: 4, version: '1.3.0' });
    expect(await ask(1)).toMatchObject({ build: 4, version: '1.3.0', forced: true });
    expect(await ask(2)).toMatchObject({ build: 4, forced: true });
    expect(await ask(3)).toMatchObject({ build: 4, forced: false });
    // The admin changes their mind.
    await api('PATCH', `/admin/app-releases/${two.id}`, { forced: false });
    expect(await ask(1)).toMatchObject({ build: 4, forced: false });
  });

  test('the file comes back whole, in pieces, and through the link that always gives the newest', async () => {
    const file = apk({ size: 5 * 1024 * 1024 });
    const { url } = await publish({ size: 5 * 1024 * 1024 });
    const whole = await fetch(url);
    expect([whole.status, whole.headers.get('content-type'), whole.headers.get('content-length')]).toEqual([200, 'application/vnd.android.package-archive', String(file.length)]);
    expect(sha(new Uint8Array(await whole.arrayBuffer()))).toBe(sha(file));
    // A download that stopped just before the end of the first part goes on from there.
    const at = PART_BYTES - 5;
    const rest = await fetch(url, { headers: { range: `bytes=${at}-` } });
    expect([rest.status, rest.headers.get('content-range')]).toEqual([206, `bytes ${at}-${file.length - 1}/${file.length}`]);
    expect(sha(new Uint8Array(await rest.arrayBuffer()))).toBe(sha(file.slice(at)));
    const few = await fetch(url, { headers: { range: 'bytes=10-19' } });
    expect(Buffer.from(await few.arrayBuffer()).equals(Buffer.from(file.slice(10, 20)))).toBe(true);
    expect((await fetch(url, { headers: { range: `bytes=${file.length}-` } })).status).toBe(416);
    const newest = await fetch(`${base}/api/v1/app/download`);
    expect(newest.url).toBe(url);
    expect(sha(new Uint8Array(await newest.arrayBuffer()))).toBe(sha(file));
    expect((await fetch(url, { method: 'HEAD' })).headers.get('content-length')).toBe(String(file.length));
    expect((await api('GET', '/admin/app-releases')).body.items[0].downloads).toBe(2); // Pieces do not count.
  });

  test('an upload that stopped goes on with the missing parts', async () => {
    const file = apk({ size: 5 * 1024 * 1024 });
    const { id } = (await start(file)).body;
    await sendPart(id, file, 1);
    expect((await api('POST', `/admin/app-releases/${id}/finish`)).status).toBe(409);
    expect((await sendPart(id, file, 0, new Uint8Array(7))).status).toBe(400);
    expect((await sendPart(id, file, 9)).status).toBe(400);
    expect((await api('PUT', `/admin/app-releases/${id}/parts/0`, file.slice(0, PART_BYTES), boss, { 'x-chunk-sha256': sha(file) })).status).toBe(503);
    expect((await start(file)).body).toMatchObject({ id, have: [1] });
    expect((await upload(file)).body).toMatchObject({ id, build: 2 });
    // One that nobody continued goes away when another starts; one in progress does not.
    const old = (await start(apk({ build: 5 }))).body.id;
    const busy = (await start(apk({ build: 6 }))).body.id;
    await AppRelease.updateOne({ _id: old }, { $set: { updated_at: new Date(Date.now() - 2 * 3600_000) } }, { timestamps: false });
    await start(apk({ build: 7 }));
    expect([await AppRelease.countDocuments({ _id: old }), await AppRelease.countDocuments({ _id: busy })]).toEqual([0, 1]);
  });

  test('an APK phones could not install is refused, says why, and leaves nothing behind', async () => {
    await publish({ build: 5 });
    const kept = await files();
    const cases: [Uint8Array, string][] = [
      [new Uint8Array(500).fill(7), 'NOT_APK'],
      [apk({ build: 6 }).slice(0, -40), 'NOT_APK'],
      [apk({ build: 6, pkg: 'com.other.app' }), 'OTHER_APP'],
      [apk({ build: 6, debuggable: true }), 'DEBUG_BUILD'],
      [apk({ build: 6, key: null }), 'NOT_SIGNED'],
      [apk({ build: 6, abis: ['arm64-v8a'] }), 'SOME_PHONES'],
      [apk({ build: 6, key: 'another key' }), 'OTHER_KEY'],
      [apk({ build: 5, version: '9.9.9' }), 'OLD_BUILD'],
      [apk({ build: 4 }), 'OLD_BUILD'],
    ];
    for (const [file, reason] of cases) {
      const res = await upload(file);
      expect([res.status, res.body.error?.details?.reason]).toEqual([400, reason]);
    }
    expect([await AppRelease.countDocuments(), await files()]).toEqual([1, kept]);
    expect((await upload(apk({ build: 6 }))).status).toBe(200);
  });

  test('deleting one removes its file, and phones go back to the one before', async () => {
    await publish({ build: 2 });
    const three = await publish({ build: 3 }, { forced: true });
    expect((await api('DELETE', `/admin/app-releases/${three.id}`, undefined, fan)).status).toBe(403);
    expect((await api('DELETE', `/admin/app-releases/${three.id}`)).status).toBe(200);
    expect([(await fetch(three.url)).status, await files()]).toEqual([404, 1]);
    expect(await ask(1)).toMatchObject({ build: 2, forced: false });
    expect((await upload(apk({ build: 3 }))).status).toBe(200); // The same number can be used again.
  });

  test('works from the storage bucket, and says so when the bucket refuses', async () => {
    const objects = new Map<string, Uint8Array>();
    let refuse = false;
    const bucket = Bun.serve({
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        const key = decodeURIComponent(u.pathname);
        if (refuse) return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
        if (req.method === 'PUT') return objects.set(key, new Uint8Array(await req.arrayBuffer())), new Response('', { headers: { etag: '"x"' } });
        if (req.method === 'DELETE') return objects.delete(key), new Response(null, { status: 204 });
        if (u.searchParams.has('list-type')) {
          const keys = [...objects.keys()].map((k) => k.replace(/^\/b\//, '')).filter((k) => k.startsWith(u.searchParams.get('prefix') ?? ''));
          return new Response(`<?xml version="1.0"?><ListBucketResult><Name>b</Name><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join('')}</ListBucketResult>`);
        }
        const body = objects.get(key);
        return body ? new Response(body.slice(), { status: 206, headers: { 'content-range': `bytes 0-${body.length - 1}/${body.length}` } }) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      },
    });
    const before = { ...env.storage };
    Object.assign(env.storage, { bucket: 'b', region: 'us-east-1', endpoint: `http://127.0.0.1:${bucket.port}`, accessKeyId: 'k', secretAccessKey: 's' });
    setS3Client(null);
    try {
      const file = apk({ build: 8, size: 3 * 1024 * 1024 });
      const out = await publish({ build: 8, size: 3 * 1024 * 1024 });
      expect(objects.size).toBe(2);
      expect(sha(new Uint8Array(await (await fetch(out.url)).arrayBuffer()))).toBe(sha(file));
      const next = apk({ build: 9 });
      const { id } = (await start(next)).body;
      refuse = true;
      expect((await sendPart(id, next, 0)).body.error.code).toBe('STORAGE_UNAVAILABLE');
      expect((await api('DELETE', `/admin/app-releases/${out.id}`)).status).toBe(503);
      expect(await ask(1)).toMatchObject({ build: 8 }); // Still there.
      refuse = false;
      expect((await api('DELETE', `/admin/app-releases/${out.id}`)).status).toBe(200);
      expect(objects.size).toBe(0);
      await api('DELETE', `/admin/app-releases/${id}`);
    } finally {
      Object.assign(env.storage, before);
      setS3Client(null);
      void bucket.stop(true);
    }
  });
});
