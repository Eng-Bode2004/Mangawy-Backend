// One link for many episodes of a series: adding, playing and removing it.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../config/env';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { initIdentity } from '../Modules/Identity_Services';
import { ContentAccessRule, ContentLicense, StreamingAsset } from '../Modules/Content_Access_Services/Models';
import { initStreaming } from '../Modules/streaming';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';

type Json = Record<string, any>;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let token = '';
const mailer = new MemoryMailer();
const work = path.resolve('.test-shared-links');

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
  for (let n = 1; n <= episodes; n++) ids.push((await api('POST', `/admin/catalog/seasons/${s.body._id}/episodes`, { episode_number: n })).body._id);
  return { animeId, ids };
}
const states = async (animeId: string) => ((await api('GET', `/admin/catalog/anime/${animeId}`)).body.seasons[0].episodes as Json[]).map((e) => e.videoState);
const watchable = async (animeId: string) => ((await api('GET', `/catalog/anime/${animeId}/episodes?lang=en`, undefined, '')).body.items as Json[]).filter((e) => e.hasVideo).map((e) => e.number);

const oldIndex = 'provider_id_1_external_asset_reference_1';

beforeAll(async () => {
  await mkdir(work, { recursive: true });
  (env.streaming as { mediaRoot: string }).mediaRoot = work;
  (env.streaming as { defaultCountry: string }).defaultCountry = 'EG';
  mongo = await MongoMemoryServer.create({ instance: { args: ['--wiredTigerCacheSizeGB', '0.25'] } });
  await connectMongo(mongo.getUri('mangawy_shared_links_test'));
  await initIdentity();
  // A database from before: one episode per link.
  await StreamingAsset.createCollection();
  await StreamingAsset.collection.createIndex({ provider_id: 1, external_asset_reference: 1 }, { name: oldIndex, unique: true, partialFilterExpression: { external_asset_reference: { $type: 'string' } } });
  expect(await initStreaming()).toEqual([]);
  const app = createApp({ mailer, oauth: { verify: async () => { throw new Error('not used'); } } });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  await api('POST', '/auth/register', { username: 'links_boss', email: 'links_boss@example.com', password: 'correct-horse-1' }, '');
  await initIdentity({ bootstrapAdminEmail: 'links_boss@example.com' });
  const step1 = await api('POST', '/admin/auth/login', { email: 'links_boss@example.com', password: 'correct-horse-1' }, '');
  token = (await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code: mailer.last('ADMIN_LOGIN')!.code }, '')).body.accessToken;
  expect(token).toBeString();
}, 120_000);

afterAll(async () => {
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
  await rm(work, { recursive: true, force: true });
});

describe('one link for many episodes', () => {
  test('the old one-episode index is replaced when the server starts', async () => {
    const names = Object.keys(await StreamingAsset.collection.indexInformation());
    expect(names).not.toContain(oldIndex);
    expect(names).toContain('provider_id_1_external_asset_reference_1_episode_id_1');
  });

  test('every chosen episode becomes watchable and plays the same link', async () => {
    const s = await addTitle('Shared Series', 'TV', 5);
    const url = 'https://partner.example.com/e/season-1';
    const added = await api('POST', `/admin/catalog/episodes/${s.ids[0]}/embeds`, { url, episodeIds: s.ids.slice(0, 4) });
    expect(added.status).toBe(201);
    expect(added.body.episodes).toBe(4);
    expect(await states(s.animeId)).toEqual(['READY', 'READY', 'READY', 'READY', 'MISSING_VIDEO']);
    expect(await watchable(s.animeId)).toEqual([1, 2, 3, 4]);
    expect(await ContentLicense.countDocuments({ content_id: s.animeId })).toBe(1);
    expect(await ContentAccessRule.countDocuments({ content_id: s.animeId })).toBe(1);

    // Again, plus one more on its own: nothing is doubled.
    expect((await api('POST', `/admin/catalog/episodes/${s.ids[0]}/embeds`, { url, episodeIds: s.ids.slice(0, 4) })).status).toBe(201);
    expect((await api('POST', `/admin/catalog/episodes/${s.ids[4]}/embeds`, { url })).body.episodes).toBe(1);
    expect(await StreamingAsset.countDocuments({ external_asset_reference: url })).toBe(5);

    const viewer = (await api('POST', '/auth/register', { username: 'shared_viewer', email: 'shared_viewer@example.com', password: 'correct-horse-9' }, '')).body.accessToken;
    for (const n of [0, 3]) {
      const play = await api('POST', '/stream/sessions', { episodeId: s.ids[n] }, viewer);
      expect(play.status).toBe(201);
      expect(play.body.episode.number).toBe(n + 1);
      expect(play.body.source).toMatchObject({ protocol: 'EMBED', url });
    }
  });

  test('a removed link leaves one episode, or all of them', async () => {
    const s = await addTitle('Removable Series', 'TV', 3);
    const url = 'https://cdn.example.com/all/index.m3u8';
    const added = await api('POST', `/admin/catalog/episodes/${s.ids[0]}/links`, { url, episodeIds: s.ids });
    expect(added.body.episodes).toBe(3);
    expect((await api('DELETE', `/admin/catalog/links/${added.body.assetId}`)).body.episodes).toBe(1);
    expect(await states(s.animeId)).toEqual(['MISSING_VIDEO', 'READY', 'READY']);
    // Adding it back switches the removed one on again.
    expect((await api('POST', `/admin/catalog/episodes/${s.ids[0]}/links`, { url })).status).toBe(201);
    expect(await states(s.animeId)).toEqual(['READY', 'READY', 'READY']);
    expect((await api('DELETE', `/admin/catalog/links/${added.body.assetId}?everywhere=true`)).body.episodes).toBe(3);
    expect(await states(s.animeId)).toEqual(['MISSING_VIDEO', 'MISSING_VIDEO', 'MISSING_VIDEO']);
  });

  test('refused for films, for episodes of two titles, and when another title uses it', async () => {
    const a = await addTitle('Title A', 'TV', 2);
    const b = await addTitle('Title B', 'TV', 1);
    const film = await addTitle('Two Part Film', 'MOVIE', 2);
    const url = 'https://cdn.example.com/a.mp4';
    expect((await api('POST', `/admin/catalog/episodes/${a.ids[0]}/links`, { url, episodeIds: [b.ids[0]] })).status).toBe(400);
    expect((await api('POST', `/admin/catalog/episodes/${film.ids[0]}/links`, { url, episodeIds: film.ids })).status).toBe(400);
    expect(await StreamingAsset.countDocuments({ external_asset_reference: url })).toBe(0);

    expect((await api('POST', `/admin/catalog/episodes/${a.ids[0]}/links`, { url, episodeIds: a.ids })).status).toBe(201);
    const taken = await api('POST', `/admin/catalog/episodes/${b.ids[0]}/links`, { url });
    expect(taken.status).toBe(409);
    expect(taken.body.error.message).toContain('"Title A"');

    const filmUrl = 'https://cdn.example.com/film.mp4';
    expect((await api('POST', `/admin/catalog/episodes/${film.ids[0]}/links`, { url: filmUrl })).status).toBe(201);
    expect((await api('POST', `/admin/catalog/episodes/${film.ids[1]}/links`, { url: filmUrl })).status).toBe(409);
  });
});
