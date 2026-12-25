// Content creators end to end: sign up as one, get approved, make a series and
// a film, upload real videos, have them reviewed, and see viewers watch, follow,
// like and comment. Requires ffmpeg.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../config/env';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { drainJobs, startJobWorker, stopJobWorker } from '../infrastructure/queue/jobs';
import { Anime, AnimeEpisode, Genre } from '../Modules/Anime_Services/Models';
import { Creator, CreatorEpisode, CreatorFollow, CreatorTitle, TitleComment, TitleLike } from '../Modules/Creator_Services/Models';
import { publishDue, refreshPopularity } from '../Modules/Creator_Services/Services/publishing';
import { clearHubCache } from '../Modules/Creator_Services/Services/viewers';
import { initIdentity } from '../Modules/Identity_Services';
import { MediaAsset, VideoUpload } from '../Modules/Media_Services/Models';
import { initStreaming } from '../Modules/streaming';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';
type Json = any;
let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let work = '';
let video: Buffer;
const mailer = new MemoryMailer();
const PASSWORD = 'correct-horse-1';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function api(method: string, url: string, body?: unknown, token?: string): Promise<{ status: number; body: Json }> {
  const raw = Buffer.isBuffer(body);
  const res = await fetch(`${base}/api/v1${url}`, {
    method,
    headers: { 'content-type': raw ? 'application/octet-stream' : 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : raw ? new Uint8Array(body as Buffer) : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}
const ok = (r: { status: number; body: Json }, status = 200) => {
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const account = async (username: string, accountType = 'USER') => {
  const b = ok(await api('POST', '/auth/register', { username, email: `${username}@example.com`, password: PASSWORD, accountType }), 201);
  return { id: b.me.user.id as string, token: b.accessToken as string, roles: b.me.roles as string[] };
};
type Person = { id: string; token: string };

const profileInput = { handle: 'Nour_Studio', name: 'Nour Studio', tagline: 'Hand-drawn worlds', bio: 'We draw short anime about Cairo nights and robots.', accent: 'cyan', links: { youtube: 'https://youtube.com/@nour' } };
const titleInput = { title: 'Neon Cairo', titleAr: 'نيون القاهرة', synopsis: 'A courier robot learns the secrets of the old city at night.', genres: ['Action', 'Sci-Fi'], tags: ['Robots'], ageRating: '13+' };
const rights = { rights: { kind: 'original', confirmed: true } };

async function studioFor(username: string, handle: string, approve = true): Promise<Person & { creatorId: string }> {
  const p = await account(username, 'CREATOR');
  const c = ok(await api('PUT', '/studio/profile', { ...profileInput, handle, name: `Studio ${handle}` }, p.token));
  if (approve) ok(await api('POST', `/admin/creators/${c.id}/approve`, undefined, admin));
  return { ...p, creatorId: c.id };
}
const picture = async (token: string) => ok(await api('POST', '/studio/images', PNG, token), 201).url as string;
async function newTitle(p: Person, over: Record<string, unknown> = {}) {
  return ok(await api('POST', '/studio/titles', { kind: 'series', ...titleInput, cover: await picture(p.token), ...over }, p.token), 201);
}
const newEpisode = async (p: Person, titleId: string, body: Record<string, unknown> = {}) => ok(await api('POST', `/studio/titles/${titleId}/episodes`, body, p.token), 201).episodeId as string;

/** Sends the test video to an episode, in chunks, and waits until it is prepared. */
async function upload(p: Person, episodeId: string, name = 'ep.mp4') {
  // Another file each time, so it never counts as a repeat.
  const bytes = Buffer.concat([video, Buffer.from(`\0${name}`)]);
  const { upload: u } = ok(await api('POST', `/studio/episodes/${episodeId}/uploads`, { fileName: name, sizeBytes: bytes.length }, p.token), 201);
  for (let i = 0; i < u.totalChunks; i++) ok(await api('PUT', `/studio/uploads/${u.id}/chunks/${i}`, bytes.subarray(i * u.chunkSize, (i + 1) * u.chunkSize), p.token));
  ok(await api('POST', `/studio/uploads/${u.id}/complete`, undefined, p.token));
  await drainJobs(100_000);
  expect(ok(await api('GET', `/studio/uploads/${u.id}`, undefined, p.token))).toMatchObject({ status: 'READY', error: null });
  return u.id as string;
}
const visible = async (id: string) => (await api('GET', `/catalog/anime/${id}`)).status === 200;
const canPlay = async (p: Person, episodeId: string) => (await api('POST', '/stream/sessions', { episodeId }, p.token)).status;
const watch = async (p: Person, episodeId: string, at: number) => ok(await api('PUT', `/progress/episodes/${episodeId}`, { positionSeconds: at, durationSeconds: 4 }, p.token));

let admin = '';
let nour: Person & { creatorId: string };
let fan: Person;

beforeAll(async () => {
  work = await mkdtemp(path.join(tmpdir(), 'mangawy-creators-'));
  (env.streaming as { mediaRoot: string }).mediaRoot = path.join(work, 'media');
  (env.streaming as { defaultCountry: string }).defaultCountry = 'EG';
  (env.uploads as { chunkBytes: number }).chunkBytes = 32 * 1024;
  (env.uploads as { protocols: string[] }).protocols = ['HLS'];
  Object.assign(env.storage, { bucket: '', accessKeyId: '', secretAccessKey: '' });
  mongo = await MongoMemoryServer.create({ instance: { args: ['--wiredTigerCacheSizeGB', '0.25'] } });
  await connectMongo(mongo.getUri('mangawy_creators_test'));
  await initIdentity();
  expect(await initStreaming()).toEqual([]);
  await Genre.create([{ name: 'Action', slug: 'action' }, { name: 'Sci-Fi', slug: 'sci-fi' }]);
  const app = createApp({ mailer, oauth: { verify: async () => { throw new Error('not used'); } } });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  await account('creator_boss');
  await initIdentity({ bootstrapAdminEmail: 'creator_boss@example.com' });
  const step = await api('POST', '/admin/auth/login', { email: 'creator_boss@example.com', password: PASSWORD });
  admin = (await api('POST', '/admin/auth/verify-code', { challengeToken: step.body.challengeToken, code: mailer.last('ADMIN_LOGIN')!.code! })).body.accessToken;
  ok(await api('POST', '/admin/import/rights', { reference: 'TEST', territories: ['WW'], expiresAt: new Date(Date.now() + 3e10).toISOString() }, admin));
  const file = path.join(work, 'src.mp4');
  // Tiny on purpose: preparing it takes a second.
  const made = Bun.spawn([process.env.FFMPEG_PATH || 'ffmpeg', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '24', '-c:a', 'aac', '-b:a', '48k', file]);
  expect(await made.exited).toBe(0);
  video = await readFile(file);
  startJobWorker({ concurrency: 1 });
  fan = await account('fan_of_nour');
}, 120_000);

afterAll(async () => {
  await stopJobWorker();
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
  await rm(work, { recursive: true, force: true });
}, 60_000);

describe('becoming a creator', () => {
  test('signing up as one opens the studio; other accounts can join later', async () => {
    const p = await account('nour', 'CREATOR');
    expect(p.roles).toEqual(['CREATOR', 'USER']);
    expect(ok(await api('GET', '/studio/profile', undefined, p.token)).profile).toBeNull();
    expect((await api('GET', '/studio/profile', undefined, fan.token)).status).toBe(403);
    const late = await account('late_creator');
    ok(await api('POST', '/studio/join', undefined, late.token));
    ok(await api('GET', '/studio/profile', undefined, late.token));

    // Applying, with a handle nobody else has.
    expect((await api('PUT', '/studio/profile', { ...profileInput, handle: 'admin' }, p.token)).status).toBe(409);
    const c = ok(await api('PUT', '/studio/profile', { ...profileInput, avatar: await picture(p.token) }, p.token));
    expect(c).toMatchObject({ handle: 'nour_studio', status: 'pending', trusted: false, verified: false });
    expect((await fetch(c.avatarUrl)).headers.get('content-type')).toBe('image/png');
    expect((await api('PUT', '/studio/profile', { ...profileInput, handle: 'NOUR_studio' }, late.token)).body.error.field).toBe('handle');
    expect(ok(await api('GET', '/studio/handle?handle=nour_studio', undefined, late.token)).free).toBe(false);
    nour = { ...p, creatorId: c.id };
  });

  test('until approved: drafts yes, videos no, and nobody finds them', async () => {
    const t = await newTitle(nour, { title: 'Draft While Waiting' });
    const ep = await newEpisode(nour, t.id);
    expect((await api('POST', `/studio/episodes/${ep}/uploads`, { fileName: 'a.mp4', sizeBytes: 10 }, nour.token)).body.error.details.reason).toBe('CREATOR_NOT_APPROVED');
    expect((await api('GET', '/creators/profile/nour_studio')).status).toBe(404);
    expect((await api('POST', `/admin/creators/${nour.creatorId}/approve`, undefined, nour.token)).status).toBe(403);
    ok(await api('DELETE', `/studio/titles/${t.id}`, undefined, nour.token));
    expect(await Anime.countDocuments()).toBe(0);
  });

  test('an admin says no with a reason, then yes', async () => {
    expect(ok(await api('GET', '/admin/creators?status=pending', undefined, admin)).items.map((c: Json) => c.owner.username)).toEqual(['nour']);
    ok(await api('POST', `/admin/creators/${nour.creatorId}/reject`, { reason: 'Please add a banner.' }, admin));
    expect(mailer.last('CREATOR_REJECTED')!.text).toContain('Please add a banner.');
    expect(ok(await api('PUT', '/studio/profile', { ...profileInput, banner: await picture(nour.token) }, nour.token)).status).toBe('pending');
    ok(await api('POST', `/admin/creators/${nour.creatorId}/approve`, undefined, admin));
    expect(mailer.last('CREATOR_APPROVED')!.to).toBe('nour@example.com');
    expect(ok(await api('GET', '/creators/profile/nour_studio')).creator).toMatchObject({ name: 'Nour Studio', followers: 0, titles: 0 });
  });
});

describe('publishing a series', () => {
  let titleId = '';
  let ep1 = '';
  let ep2 = '';

  test('a video uploads, stays private until the review, and its creator and admins can preview it', async () => {
    const t = await newTitle(nour);
    titleId = t.id;
    expect(t).toMatchObject({ status: 'draft', live: false, titleAr: 'نيون القاهرة', genres: expect.arrayContaining(['Action', 'Sci-Fi']) });
    ep1 = await newEpisode(nour, titleId, { title: 'Night One', introStart: 0, introEnd: 2 });
    expect((await api('POST', `/studio/titles/${titleId}/submit`, rights, nour.token)).body.error.details.reason).toBe('NO_VIDEO');
    await upload(nour, ep1, 'one.mp4');
    expect(await visible(titleId)).toBe(false);
    // The review needs the creator's word that the work is theirs.
    expect((await api('POST', `/studio/titles/${titleId}/submit`, { rights: { kind: 'original', confirmed: false } }, nour.token)).status).toBe(400);
    expect((await api('POST', `/studio/titles/${titleId}/submit`, { rights: { kind: 'licensed', confirmed: true } }, nour.token)).status).toBe(400);
    const sent = ok(await api('POST', `/studio/titles/${titleId}/submit`, rights, nour.token));
    expect(sent).toMatchObject({ published: false, episodes: 1, title: { status: 'review', rights: { kind: 'original' } } });
    expect(await visible(titleId)).toBe(false);
    expect(await canPlay(fan, ep1)).toBe(404);
    expect(await canPlay(nour, ep1)).toBe(201);
    expect(await canPlay({ id: '', token: admin }, ep1)).toBe(201);
    expect(ok(await api('GET', '/admin/creators/queue', undefined, admin)).items.map((x: Json) => x.id)).toEqual([titleId]);
  }, 60_000);

  test('approved: it is on Home, in lists and on the creator’s page, and it plays', async () => {
    ok(await api('POST', `/admin/creators/titles/${titleId}/approve`, {}, admin));
    expect(mailer.last('TITLE_APPROVED')!.subject).toContain('Neon Cairo');
    clearHubCache();
    const card = { id: titleId, kind: 'series', playableEpisodes: 1, creator: { handle: 'nour_studio', name: 'Nour Studio', verified: false } };
    expect(ok(await api('GET', '/catalog/anime?kind=series&lang=en')).items[0]).toMatchObject(card);
    expect(ok(await api('GET', '/catalog/anime?q=نيون')).items[0].title).toBe('نيون القاهرة');
    expect(ok(await api('GET', '/catalog/home')).sections.map((s: Json) => s.key)).toContain('creators');
    const hub = ok(await api('GET', '/creators/hub?lang=en'));
    expect(hub.fresh[0]).toMatchObject(card);
    expect(hub.creators[0]).toMatchObject({ handle: 'nour_studio', titles: 1 });
    expect(ok(await api('GET', '/creators/profile/nour_studio')).items).toHaveLength(1);
    expect(await canPlay(fan, ep1)).toBe(201);
  });

  test('viewers follow, like and comment; the creator pins and removes', async () => {
    expect(ok(await api('PUT', `/creators/${nour.creatorId}/follow`, undefined, fan.token))).toEqual({ following: true, followers: 1 });
    expect(ok(await api('PUT', `/creators/${nour.creatorId}/follow`, undefined, fan.token)).followers).toBe(1);
    expect((await api('PUT', `/creators/${nour.creatorId}/follow`, undefined, nour.token)).status).toBe(409);
    expect(ok(await api('PUT', `/creators/titles/${titleId}/like`, undefined, fan.token))).toEqual({ liked: true, likes: 1 });
    ok(await api('POST', `/creators/titles/${titleId}/comments`, { text: 'Loved the lights!' }, fan.token), 201);
    const list = ok(await api('POST', `/creators/titles/${titleId}/comments`, { text: 'Thank you!' }, nour.token), 201);
    expect(list.items.map((m: Json) => [m.text, m.author.isCreator, m.canDelete])).toEqual([['Thank you!', true, true], ['Loved the lights!', false, true]]);
    const fans = list.items[1].id;
    expect((await api('PUT', `/creators/comments/${fans}/pin`, { pinned: true }, fan.token)).status).toBe(403);
    ok(await api('PUT', `/creators/comments/${fans}/pin`, { pinned: true }, nour.token));
    expect(ok(await api('GET', `/creators/titles/${titleId}/comments`)).items[0]).toMatchObject({ text: 'Loved the lights!', pinned: true, canDelete: false });
    expect((await api('DELETE', `/creators/comments/${list.items[0].id}`, undefined, fan.token)).status).toBe(403);
    ok(await api('DELETE', `/creators/comments/${list.items[0].id}`, undefined, nour.token));
    expect(ok(await api('GET', `/creators/titles/${titleId}`, undefined, fan.token))).toMatchObject({ creator: { handle: 'nour_studio', followers: 1 }, liked: true, following: true, likes: 1, comments: 1, isMe: false });
    expect(ok(await api('GET', '/creators/hub', undefined, fan.token)).fromFollowing.map((x: Json) => x.id)).toEqual([titleId]);
    // A title that is nobody's has no extras.
    const plain = await Anime.create({ title: 'Catalogue Title', format: 'TV', status: 'FINISHED', is_published: true });
    expect(ok(await api('GET', `/creators/titles/${plain._id}`))).toEqual({ creator: null });
    await plain.deleteOne();
  });

  test('the studio counts views, watch time and where people stop, without the creator’s own viewing', async () => {
    await watch(fan, ep1, 3);
    await watch(nour, ep1, 4);
    const o = ok(await api('GET', '/studio/overview?days=7', undefined, nour.token));
    expect(o.period).toMatchObject({ views: 1, viewers: 1, newFollowers: 1 });
    expect(o.allTime).toMatchObject({ views: 1, followers: 1, likes: 1, liveTitles: 1 });
    expect(o.series).toHaveLength(7);
    expect(o.series.at(-1).views).toBe(1);
    expect(o.retention.map((r: Json) => r.share)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0]);
    expect(o.hours.reduce((n: number, h: Json) => n + h.views, 0)).toBe(1);
    expect(o.topEpisodes[0]).toMatchObject({ number: 1, views: 1 });
    expect(o.level).toMatchObject({ key: 'rookie', number: 1 });
    expect(o.storage.usedBytes).toBeGreaterThan(1000);
    await refreshPopularity();
    expect((await Anime.findById(titleId).lean())!.popularity_score).toBe(35); // two viewers and one like
  });

  test('a premiere waits for its time with a countdown, then opens by itself', async () => {
    const at = new Date(Date.now() + 3_600_000);
    ep2 = await newEpisode(nour, titleId, { title: 'Night Two', publishAt: at.toISOString() });
    await upload(nour, ep2, 'two.mp4');
    expect(ok(await api('POST', `/studio/titles/${titleId}/submit`, rights, nour.token)).title.status).toBe('approved');
    // Saying no to a new episode leaves the title out there.
    ok(await api('POST', `/admin/creators/titles/${titleId}/reject`, { reason: 'The sound is missing.', episodeIds: [ep2] }, admin));
    expect(await visible(titleId)).toBe(true);
    ok(await api('POST', `/studio/titles/${titleId}/submit`, rights, nour.token));
    ok(await api('POST', `/admin/creators/titles/${titleId}/approve`, { episodeIds: [ep2] }, admin));
    expect(await canPlay(fan, ep2)).toBe(404);
    const extras = ok(await api('GET', `/creators/titles/${titleId}`));
    expect(extras.premieres).toEqual([{ number: 2, title: 'Night Two', seasonNumber: 1, at: at.toISOString() }]);
    expect(ok(await api('GET', `/catalog/anime/${titleId}`)).nextEpisode).toMatchObject({ number: 2, airsAt: at.toISOString() });
    expect(await publishDue(new Date(at.getTime() - 1000))).toBe(0);
    await CreatorEpisode.updateOne({ episode_id: ep2 }, { publish_at: new Date(Date.now() - 1000) });
    expect(await publishDue()).toBe(1);
    expect(await canPlay(fan, ep2)).toBe(201);
    expect(ok(await api('GET', `/catalog/anime/${titleId}/episodes`)).items.map((e: Json) => e.number)).toEqual([1, 2]);
  }, 60_000);

  test('a replaced video is reviewed again; the creator can pause; an admin can take it down', async () => {
    await upload(nour, ep2, 'two-b.mp4');
    expect(await canPlay(fan, ep2)).toBe(404);
    expect(await canPlay(fan, ep1)).toBe(201);
    ok(await api('PUT', `/studio/titles/${titleId}/paused`, { paused: true }, nour.token));
    expect(await visible(titleId)).toBe(false);
    ok(await api('PUT', `/studio/titles/${titleId}/paused`, { paused: false }, nour.token));
    expect(await visible(titleId)).toBe(true);

    ok(await api('POST', `/admin/creators/titles/${titleId}/remove`, { reason: 'A rights complaint arrived.' }, admin));
    expect(await visible(titleId)).toBe(false);
    expect(await canPlay(fan, ep1)).toBe(404);
    expect((await api('POST', `/studio/titles/${titleId}/submit`, rights, nour.token)).body.error.details.reason).toBe('TITLE_REMOVED');
    ok(await api('POST', `/admin/creators/titles/${titleId}/restore`, undefined, admin));
    expect(await visible(titleId)).toBe(true);

    ok(await api('POST', `/admin/creators/${nour.creatorId}/suspend`, { reason: 'Checking a report.' }, admin));
    expect(await visible(titleId)).toBe(false);
    expect((await api('PUT', `/studio/titles/${titleId}`, titleInput, nour.token)).status).toBe(403);
    ok(await api('POST', `/admin/creators/${nour.creatorId}/approve`, undefined, admin));
    expect(await visible(titleId)).toBe(true);
  }, 60_000);

  test('nobody can touch another creator’s work', async () => {
    const thief = await studioFor('thief', 'thief_one');
    for (const [m, u, b] of [['GET', `/studio/titles/${titleId}`], ['PUT', `/studio/titles/${titleId}`, titleInput], ['DELETE', `/studio/titles/${titleId}`], ['POST', `/studio/titles/${titleId}/episodes`, {}], ['POST', `/studio/titles/${titleId}/submit`, rights], ['PUT', `/studio/episodes/${ep1}`, {}], ['DELETE', `/studio/episodes/${ep1}`], ['DELETE', `/studio/episodes/${ep1}/video`], ['POST', `/studio/episodes/${ep1}/uploads`, { fileName: 'x.mp4', sizeBytes: 5 }]] as const) {
      expect([m, u, (await api(m, u, b, thief.token)).status]).toEqual([m, u, 404]);
    }
    const u = (await VideoUpload.findOne({ 'match.episode_id': ep1 }).lean())!._id;
    expect((await api('DELETE', `/studio/uploads/${u}`, undefined, thief.token)).status).toBe(404);
    // Nor a picture.
    const cover = (await MediaAsset.findOne({ storage_key: { $regex: `^creators/${nour.id}/` } }).lean())!._id;
    expect((await api('POST', '/studio/titles', { kind: 'series', ...titleInput, cover }, thief.token)).body.error.field).toBe('cover');
  });

  test('deleting an episode, then the title, removes the files too', async () => {
    ok(await api('DELETE', `/studio/episodes/${ep2}`, undefined, nour.token));
    expect(await AnimeEpisode.exists({ _id: ep2 })).toBeNull();
    ok(await api('DELETE', `/studio/titles/${titleId}`, undefined, nour.token));
    expect(await visible(titleId)).toBe(false);
    expect(await MediaAsset.countDocuments({ storage_key: { $regex: `^anime/${titleId}/` } })).toBe(0);
    expect(await Promise.all([Anime, CreatorTitle, CreatorEpisode, TitleLike, TitleComment, VideoUpload].map((m) => (m as typeof Anime).countDocuments()))).toEqual([0, 0, 0, 0, 0, 0]);
  }, 30_000);
});

describe('films, trust and space', () => {
  test('a trusted creator’s film goes out at once; a full studio cannot upload', async () => {
    const p = await studioFor('trusted_one', 'trusted_films');
    expect(ok(await api('PUT', `/admin/creators/${p.creatorId}/privileges`, { trusted: true, verified: true }, admin))).toMatchObject({ trusted: true, verified: true });
    const film = await newTitle(p, { kind: 'movie', title: 'One Long Night' });
    const only = film.seasons[0].episodes[0].id;
    expect((await api('POST', `/studio/titles/${film.id}/episodes`, {}, p.token)).status).toBe(409);
    await upload(p, only, 'film.mp4');
    expect(ok(await api('POST', `/studio/titles/${film.id}/submit`, rights, p.token)).published).toBe(true);
    expect(ok(await api('GET', '/catalog/anime?kind=movie&lang=en')).items[0]).toMatchObject({ title: 'One Long Night', kind: 'movie', creator: { verified: true } });

    await Creator.updateOne({ _id: p.creatorId }, { quota_bytes: 2000 });
    const second = await newTitle(p, { kind: 'short', title: 'Too Big' });
    expect((await api('POST', `/studio/episodes/${second.seasons[0].episodes[0].id}/uploads`, { fileName: 'b.mp4', sizeBytes: 5000 }, p.token)).body.error.details.reason).toBe('QUOTA');

    // Deleting the account takes the studio, its videos and what people left there.
    ok(await api('PUT', `/creators/${p.creatorId}/follow`, undefined, fan.token));
    ok(await api('DELETE', `/admin/users/${p.id}`, undefined, admin));
    expect(await visible(film.id)).toBe(false);
    expect(await Creator.exists({ _id: p.creatorId })).toBeNull();
    expect(await CreatorFollow.exists({ creator_id: p.creatorId })).toBeNull();
    expect(await MediaAsset.countDocuments({ storage_key: { $regex: `^(anime/${film.id}|creators/${p.id})/` } })).toBe(0);
  }, 60_000);
});
