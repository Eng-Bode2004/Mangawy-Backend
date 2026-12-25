// Arranging the Home page and the Series and Movies lists from the admin.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../config/env';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { Anime } from '../Modules/Anime_Services/Models';
import { initIdentity } from '../Modules/Identity_Services';
import { initStreaming } from '../Modules/streaming';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';

type Json = Record<string, any>;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let token = '';
const mailer = new MemoryMailer();
const work = path.resolve('.test-home-layout');
const id: Record<string, string> = {};
const nameOf = (x: string) => Object.keys(id).find((k) => id[k] === x)!;

async function api(method: string, p: string, body?: unknown, auth = token): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api/v1${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}
const list = async (query: string) => ((await api('GET', `/catalog/anime?lang=en&${query}`, undefined, '')).body.items as Json[]).map((a) => nameOf(a.id));
const home = async () => (await api('GET', '/catalog/home?lang=en', undefined, '')).body.sections as Json[];
const row = async (key: string) => ((await home()).find((s) => s.key === key)!.items as Json[]).map((a) => nameOf(a.id));
const version = async () => (await api('GET', '/admin/catalog/home')).body.version as number;
const save = async (sections: { key: string; visible?: boolean; titles?: string[] }[], v?: number) =>
  api('PUT', '/admin/catalog/home', { version: v ?? (await version()), sections: sections.map((s) => ({ key: s.key, visible: s.visible ?? true, ids: (s.titles ?? []).map((t) => id[t]) })) });
const S = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `s${from + i}`);

beforeAll(async () => {
  await mkdir(work, { recursive: true });
  (env.streaming as { mediaRoot: string }).mediaRoot = work;
  mongo = await MongoMemoryServer.create({ instance: { args: ['--wiredTigerCacheSizeGB', '0.25'] } });
  await connectMongo(mongo.getUri('mangawy_home_layout_test'));
  await initIdentity();
  expect(await initStreaming()).toEqual([]);
  const app = createApp({ mailer, oauth: { verify: async () => { throw new Error('not used'); } } });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  await api('POST', '/auth/register', { username: 'home_boss', email: 'home_boss@example.com', password: 'correct-horse-1' }, '');
  await initIdentity({ bootstrapAdminEmail: 'home_boss@example.com' });
  const step1 = await api('POST', '/admin/auth/login', { email: 'home_boss@example.com', password: 'correct-horse-1' }, '');
  token = (await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code: mailer.last('ADMIN_LOGIN')!.code }, '')).body.accessToken;
  expect(token).toBeString();
  // s1 is the most popular series, m1 the most popular film; the scores go the other way.
  const add = async (n: string, format: 'TV' | 'MOVIE', popularity: number, score: number) => {
    id[n] = (await Anime.create({ title: `Title ${n}`, format, status: 'FINISHED', is_published: true, popularity_score: popularity, average_score: score }))._id;
  };
  for (let i = 1; i <= 20; i++) await add(`s${i}`, 'TV', 1000 - i, i);
  for (let i = 1; i <= 5; i++) await add(`m${i}`, 'MOVIE', 500 - i, i);
}, 120_000);

afterAll(async () => {
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
  await rm(work, { recursive: true, force: true });
});

describe('arranging the Home page', () => {
  test('before anything is arranged: the usual parts and the usual order', async () => {
    expect((await home()).map((s) => s.key)).toEqual(['spotlight', 'ready', 'creators', 'series', 'discover', 'movies', 'top', 'genres', 'manga', 'shops']);
    expect(await row('series')).toEqual(S(1, 14));
    expect(await row('movies')).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    expect((await row('top'))[0]).toBe('s20');
    expect(await row('spotlight')).toEqual(S(1, 5)); // Nothing is watchable yet.
    expect(await row('ready')).toEqual([]);
  });

  test('placed titles lead the row and the list, and paging neither repeats nor skips', async () => {
    const r = await save([{ key: 'series', titles: ['s18', 's3', 's20'] }, { key: 'movies', titles: ['m5'] }]);
    expect(r.status).toBe(200);
    expect((await row('series')).slice(0, 5)).toEqual(['s18', 's3', 's20', 's1', 's2']);
    expect(await row('movies')).toEqual(['m5', 'm1', 'm2', 'm3', 'm4']);
    const wanted = ['s18', 's3', 's20', 's1', 's2', ...S(4, 17), 's19'];
    for (const size of [2, 3, 7, 30]) {
      const all: string[] = [];
      for (let p = 1; p <= Math.ceil(20 / size); p++) all.push(...(await list(`kind=series&limit=${size}&page=${p}`)));
      expect(all).toEqual(wanted);
    }
    expect(await list('kind=movie')).toEqual(['m5', 'm1', 'm2', 'm3', 'm4']);
    expect((await api('GET', '/catalog/anime?kind=series&limit=7', undefined, '')).body).toMatchObject({ total: 20, pages: 3 });
  });

  test('an order the viewer picks, and a search, stay as they are', async () => {
    expect((await list('kind=series&sort=score'))[0]).toBe('s20');
    expect((await list('kind=series&sort=title'))[0]).toBe('s1');
    expect((await list('kind=series&q=Title%20s1')).slice(0, 2)).toEqual(['s1', 's10']);
    expect((await list('limit=3'))).toEqual(['s1', 's2', 's3']);
  });

  test('parts move and hide; the banner stays first and shows only what was chosen', async () => {
    await save([{ key: 'movies' }, { key: 'series', visible: false, titles: ['s9'] }, { key: 'spotlight', titles: ['m2', 's7'] }, { key: 'top', titles: ['s1'] }]);
    const now = await home();
    expect(now.map((s) => s.key)).toEqual(['spotlight', 'movies', 'top', 'ready', 'creators', 'discover', 'genres', 'manga', 'shops']);
    expect(await row('spotlight')).toEqual(['m2', 's7']);
    expect((await row('top')).slice(0, 2)).toEqual(['s1', 's20']);
    // Hidden on Home, but the Series list still follows it.
    expect((await list('kind=series'))[0]).toBe('s9');
    const admin = (await api('GET', '/admin/catalog/home')).body;
    const top = admin.sections.find((s: Json) => s.key === 'top');
    expect(top.placed.map((a: Json) => nameOf(a.id))).toEqual(['s1']);
    expect(top.usual.map((a: Json) => nameOf(a.id))).not.toContain('s1');
  });

  test('an unpublished title leaves the page but keeps its place', async () => {
    await save([{ key: 'series', titles: ['s4', 's8'] }]);
    await Anime.updateOne({ _id: id.s4 }, { is_published: false });
    expect((await list('kind=series')).slice(0, 2)).toEqual(['s8', 's1']);
    const s = (await api('GET', '/admin/catalog/home')).body.sections.find((x: Json) => x.key === 'series');
    expect(s.placed.map((a: Json) => [nameOf(a.id), a.isPublished])).toEqual([['s4', false], ['s8', true]]);
    await Anime.updateOne({ _id: id.s4 }, { is_published: true });
    expect((await list('kind=series')).slice(0, 2)).toEqual(['s4', 's8']);
  });

  test('refused: a film among the series, a part twice, a long banner, an old copy, and other people', async () => {
    const film = await save([{ key: 'series', titles: ['m1'] }]);
    expect(film.status).toBe(400);
    expect(film.body.error.message).toContain('Title m1');
    expect((await save([{ key: 'series' }, { key: 'series' }])).status).toBe(400);
    expect((await save([{ key: 'spotlight', titles: S(1, 11) }])).status).toBe(400);
    const v = await version();
    expect((await save([{ key: 'series', titles: ['s2'] }], v)).status).toBe(200);
    expect((await save([{ key: 'series', titles: ['s5'] }], v)).status).toBe(409);
    expect((await save([{ key: 'series' }], 0)).status).toBe(409);
    expect((await list('kind=series'))[0]).toBe('s2');
    expect((await api('GET', '/admin/catalog/home', undefined, '')).status).toBe(401);
    const viewer = (await api('POST', '/auth/register', { username: 'home_viewer', email: 'home_viewer@example.com', password: 'correct-horse-9' }, '')).body.accessToken;
    expect((await api('PUT', '/admin/catalog/home', { version: v, sections: [] }, viewer)).status).toBe(403);
  });
});
