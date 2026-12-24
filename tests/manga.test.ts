// Manga: an admin adds a title and sends chapters page by page; people read them.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readdir, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../config/env';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { initIdentity } from '../Modules/Identity_Services';
import { MangaPage } from '../Modules/Manga_Services/Models';
import { MediaAsset } from '../Modules/Media_Services/Models';
import { initStreaming } from '../Modules/streaming';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';

type Json = Record<string, any>;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let boss = '';
let reader = '';
const mailer = new MemoryMailer();
const work = path.resolve('.test-manga');

async function api(method: string, p: string, body?: unknown, token = boss): Promise<{ status: number; body: Json }> {
  const raw = body instanceof Uint8Array;
  const res = await fetch(`${base}/api/v1${p}`, {
    method,
    headers: { 'content-type': raw ? 'image/webp' : 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}
/** Bytes that look like a WebP picture; `mark` tells them apart. */
const image = (mark: number) => new Uint8Array([...Buffer.from('RIFF0000WEBP'), mark, 1, 2, 3]);
const markAt = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer())[12];
const start = (manga: string, number: number, pageCount: number, fileKey = `ch${number}.pdf`) => api('POST', `/admin/manga/${manga}/chapters`, { number, pageCount, fileKey });
const send = (u: Json, n: number, mark = n) => api('PUT', `/admin/manga/chapters/${u.chapterId}/uploads/${u.uploadId}/pages/${n}?width=1200&height=1800`, image(mark));
const finish = (u: Json) => api('POST', `/admin/manga/chapters/${u.chapterId}/uploads/${u.uploadId}/finish`);
const publish = async (manga: string, number: number, pages: number, from = 0) => {
  const u = (await start(manga, number, pages, `ch${number}-${from}.pdf`)).body;
  await Promise.all(Array.from({ length: pages }, (_, i) => send(u, i + 1, from + i + 1)));
  expect((await finish(u)).status).toBe(200);
  return u.chapterId as string;
};
const create = async (over: Json = {}) => (await api('POST', '/admin/manga', { title: 'Star Forge', confirmRights: true, ...over })).body;
const details = (id: string, lang = 'en') => api('GET', `/manga/${id}?lang=${lang}`, undefined, '');
const files = async () => ((await readdir(path.join(work, 'manga'), { recursive: true, withFileTypes: true }).catch(() => [])) as { isFile(): boolean }[]).filter((f) => f.isFile()).length;

beforeAll(async () => {
  await mkdir(work, { recursive: true });
  (env.streaming as { mediaRoot: string }).mediaRoot = work;
  (env.storage as { bucket: string }).bucket = '';
  mongo = await MongoMemoryServer.create({ instance: { args: ['--wiredTigerCacheSizeGB', '0.25'] } });
  await connectMongo(mongo.getUri('mangawy_manga_test'));
  await initIdentity();
  expect(await initStreaming()).toEqual([]);
  const app = createApp({ mailer, oauth: { verify: async () => { throw new Error('not used'); } } });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  await api('POST', '/auth/register', { username: 'manga_boss', email: 'manga_boss@example.com', password: 'correct-horse-1' }, '');
  await initIdentity({ bootstrapAdminEmail: 'manga_boss@example.com' });
  const step1 = await api('POST', '/admin/auth/login', { email: 'manga_boss@example.com', password: 'correct-horse-1' }, '');
  boss = (await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code: mailer.last('ADMIN_LOGIN')!.code }, '')).body.accessToken;
  reader = (await api('POST', '/auth/register', { username: 'manga_reader', email: 'manga_reader@example.com', password: 'correct-horse-9' }, '')).body.accessToken;
  expect([typeof boss, typeof reader]).toEqual(['string', 'string']);
}, 120_000);

afterAll(async () => {
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
  await rm(work, { recursive: true, force: true });
});

describe('manga', () => {
  test('adding one needs an admin, a title and the rights; the cover shows to everyone', async () => {
    expect((await api('POST', '/admin/manga', { title: 'X', confirmRights: true }, reader)).status).toBe(403);
    expect((await api('POST', '/admin/manga', { title: 'X', confirmRights: true }, '')).status).toBe(401);
    expect((await api('POST', '/admin/manga', { title: 'X' })).status).toBe(400);
    expect((await api('POST', '/admin/manga', { title: ' ', confirmRights: true })).status).toBe(400);
    const cover = (await api('POST', '/admin/manga/covers', image(77))).body;
    const m = await create({ title: 'Moon Harbor', titleAr: 'ميناء القمر', author: 'Sana K.', synopsis: 'A port.', synopsisAr: 'ميناء.', genres: ['fantasy', 'drama'], chapterCount: 12, coverId: cover.id, year: 2024 });
    expect(m).toMatchObject({ title: 'Moon Harbor', chapterCount: 12, readyChapters: 0, isPublished: true, direction: 'RTL', chapters: [] });
    const en = (await details(m.id)).body;
    expect(en).toMatchObject({ title: 'Moon Harbor', otherTitle: 'ميناء القمر', synopsis: 'A port.', chapterCount: 12, readyChapters: 0 });
    expect(en.genres).toEqual([{ key: 'fantasy', name: 'Fantasy' }, { key: 'drama', name: 'Drama' }]);
    expect((await details(m.id, 'ar')).body).toMatchObject({ title: 'ميناء القمر', synopsis: 'ميناء.' });
    expect(await markAt(en.coverUrl)).toBe(77);
    expect((await fetch(en.coverUrl)).headers.get('access-control-allow-origin')).toBe('*');
    // A new cover replaces the file of the old one.
    const next = (await api('POST', '/admin/manga/covers', image(78))).body;
    expect((await api('PATCH', `/admin/manga/${m.id}`, { coverId: next.id })).body.coverId).toBe(next.id);
    expect((await fetch(en.coverUrl)).status).toBe(404);
    expect((await api('PATCH', `/admin/manga/${m.id}`, { coverId: crypto.randomUUID() })).status).toBe(400);
  });

  test('a chapter appears only when all its pages arrived, in order', async () => {
    const m = await create();
    const u = (await start(m.id, 1, 3)).body;
    await send(u, 3);
    await send(u, 1);
    const early = await finish(u);
    expect([early.status, early.body.error.details.missing]).toEqual([409, [2]]);
    expect((await details(m.id)).body.chapters).toEqual([]);
    expect((await api('GET', `/admin/manga/${m.id}`)).body.chapters[0]).toMatchObject({ number: 1, isReady: false, unfinished: { sent: 2, pageCount: 3 } });
    // The same file again carries on; page 1 sent twice keeps one picture.
    expect((await start(m.id, 1, 3)).body).toEqual({ ...u, have: expect.arrayContaining([1, 3]) });
    await send(u, 1, 9);
    await send(u, 2);
    expect((await send(u, 4)).status).toBe(400);
    expect((await finish(u)).status).toBe(200);
    expect((await finish(u)).status).toBe(200);
    expect((await details(m.id)).body).toMatchObject({ readyChapters: 1, isNew: true, chapters: [{ id: u.chapterId, number: 1, pageCount: 3 }] });
    const read = (await api('GET', `/manga/chapters/${u.chapterId}?lang=en`, undefined, reader)).body;
    expect(read.pages.map((p: Json) => [p.number, p.width, p.height])).toEqual([[1, 1200, 1800], [2, 1200, 1800], [3, 1200, 1800]]);
    expect(await Promise.all(read.pages.map((p: Json) => markAt(p.url)))).toEqual([9, 2, 3]);
    expect((await api('GET', `/manga/chapters/${u.chapterId}`, undefined, '')).status).toBe(401);
  });

  test('a new PDF replaces the pages at once and leaves no old files', async () => {
    const m = await create();
    const before = await files();
    const id = await publish(m.id, 1, 4);
    const u = (await start(m.id, 1, 2, 'better.pdf')).body;
    expect(u.chapterId).toBe(id);
    await send(u, 1, 51);
    // Until it is complete, people keep the old pages.
    expect((await api('GET', `/manga/chapters/${id}`, undefined, reader)).body.pages).toHaveLength(4);
    await send(u, 2, 52);
    await finish(u);
    const now = (await api('GET', `/manga/chapters/${id}`, undefined, reader)).body.pages;
    expect(await Promise.all(now.map((p: Json) => markAt(p.url)))).toEqual([51, 52]);
    expect(await files()).toBe(before + 2);
  });

  test('cancelling and starting over clean up; a late page is refused', async () => {
    const m = await create();
    const before = await files();
    const a = (await start(m.id, 7, 5, 'a.pdf')).body;
    await send(a, 1);
    const b = (await start(m.id, 7, 6, 'b.pdf')).body;
    expect(b.uploadId).not.toBe(a.uploadId);
    expect((await send(a, 2)).status).toBe(409);
    await send(b, 1);
    expect((await api('DELETE', `/admin/manga/chapters/${b.chapterId}/uploads`)).status).toBe(200);
    expect((await api('GET', `/admin/manga/${m.id}`)).body.chapters).toEqual([]);
    expect(await files()).toBe(before);
  });

  test('chapters sort by number, link to each other, and can be renamed or removed', async () => {
    const m = await create();
    const ids: Record<string, string> = {};
    for (const n of [10, 2, 2.5]) ids[n] = await publish(m.id, n, 1);
    expect((await details(m.id)).body.chapters.map((c: Json) => c.number)).toEqual([2, 2.5, 10]);
    expect((await api('GET', `/manga/chapters/${ids[2.5]}`, undefined, reader)).body).toMatchObject({ previous: { id: ids[2], number: 2 }, next: { id: ids[10], number: 10 } });
    expect((await api('PATCH', `/admin/manga/chapters/${ids[10]}`, { number: 2 })).status).toBe(409);
    expect((await api('PATCH', `/admin/manga/chapters/${ids[10]}`, { number: 3, title: 'Dawn' })).body).toMatchObject({ number: 3, title: 'Dawn' });
    expect((await api('DELETE', `/admin/manga/chapters/${ids[2]}`)).body).toEqual({ deleted: true, pages: 1 });
    expect((await details(m.id)).body.readyChapters).toBe(2);
    expect((await start(m.id, 1.234, 1)).status).toBe(400);
  });

  test('the place in a book is kept, and a finished chapter starts again from page 1', async () => {
    const m = await create({ title: 'Paper Kite' });
    const one = await publish(m.id, 1, 5);
    const two = await publish(m.id, 2, 3);
    const put = (id: string, page: number) => api('PUT', `/manga/chapters/${id}/reading`, { page }, reader);
    const resume = async (id: string) => (await api('GET', `/manga/chapters/${id}`, undefined, reader)).body.resumePage;
    await Promise.all([put(one, 3), put(one, 3), put(one, 3)]);
    expect(await resume(one)).toBe(3);
    expect(await resume(two)).toBe(1);
    expect((await put(one, 5)).body).toEqual({ page: 5, finished: true });
    expect(await resume(one)).toBe(1);
    await put(two, 2);
    expect((await api('GET', `/manga/${m.id}/reading`, undefined, reader)).body).toEqual({ chapterId: two, page: 2, finishedChapterIds: [one] });
    const h = (await api('GET', '/manga/reading?lang=en', undefined, reader)).body.items;
    expect(h[0]).toMatchObject({ manga: { title: 'Paper Kite' }, chapter: { id: two, number: 2, pageCount: 3 }, page: 2, finishedChapters: 1 });
    expect((await api('GET', `/admin/manga/${m.id}`)).body.readers).toBe(1);
    // The admin reads nothing here; each person has their own place.
    expect((await api('GET', `/manga/${m.id}/reading`)).body.chapterId).toBeNull();
  });

  test('the list searches, filters and hides unpublished manga', async () => {
    const m = await create({ title: 'Zephyr (Remix)', titleAr: 'نسيم', author: 'Omar Q', genres: ['sports'], status: 'COMPLETED' });
    await publish(m.id, 1, 1);
    const find = async (q: string) => ((await api('GET', `/manga?lang=en&${q}`, undefined, '')).body.items as Json[]).map((x) => x.title);
    for (const q of ['q=zephyr%20(rem', `q=${encodeURIComponent('نسيم')}`, 'q=omar', 'genre=sports', 'status=COMPLETED']) expect(await find(q)).toEqual(['Zephyr (Remix)']);
    expect((await find('limit=60'))[0]).toBe('Zephyr (Remix)');
    expect(await find('q=((')).toEqual([]);
    await api('PATCH', `/admin/manga/${m.id}`, { isPublished: false });
    expect(await find('genre=sports')).toEqual([]);
    expect((await details(m.id)).status).toBe(404);
    expect((await api('GET', '/admin/manga?q=zephyr')).body.items).toHaveLength(1);
  });

  test('deleting a manga removes its chapters, pages, cover and readers', async () => {
    const before = await files();
    const cover = (await api('POST', '/admin/manga/covers', image(5))).body;
    const m = await create({ title: 'Gone', coverId: cover.id });
    const c = await publish(m.id, 1, 3);
    await api('PUT', `/manga/chapters/${c}/reading`, { page: 1 }, reader);
    expect((await api('DELETE', `/admin/manga/${m.id}`)).body).toEqual({ title: 'Gone', chapters: 1, pages: 3 });
    expect(await files()).toBe(before);
    expect(await MangaPage.countDocuments({ chapter_id: c })).toBe(0);
    expect(await MediaAsset.countDocuments({ _id: cover.id })).toBe(0);
    expect((await api('GET', '/manga/reading', undefined, reader)).body.items.some((x: Json) => x.manga.title === 'Gone')).toBe(false);
  });
});
