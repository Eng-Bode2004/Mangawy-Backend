// End-to-end tests of the catalogue → access → streaming → progress flow,
// against a real (in-memory) MongoDB, real ffmpeg-packaged HLS/DASH/MP4 media
// owned by Mangawy, and a real HTTP origin for the licensed-origin adapter.
// Requires ffmpeg + ffprobe; the suite fails (it does not skip) without them.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { initIdentity, type ExternalIdentity, type OAuthVerifier } from '../Modules/Identity_Services';
import { AppError } from '../common/errors';
import { CircuitBreaker, TtlCache } from '../common/resilience';
import { hostAllowed } from '../common/safeFetch';
import { initStreaming } from '../Modules/streaming';
import { seedDemoTitle } from '../Modules/Media_Services/Services/demo';
import { ffmpegAvailable } from '../Modules/Media_Services/Services/packager';
import { mediaRoot } from '../Modules/Media_Services/Services/storage';
import { parseDash, parseHls, inspectSource } from '../Modules/Media_Services/Services/manifests';
import { signPlayback, verifyPlayback } from '../Modules/Media_Services/Services/playbackTokens';
import { ContentLicense, StreamingAsset, StreamingSession } from '../Modules/Content_Access_Services/Models';
import { clearStreamingCaches } from '../Modules/Content_Access_Services/Services/engine';
import { assetUrl } from '../Modules/Content_Access_Services/Services/providers/licensedOrigin';
import { AuditLog } from '../Modules/Audit_Services';
import { importFromAniList } from '../Modules/Integrations_Services/Services/anilist';
import { Anime, AnimeEpisode } from '../Modules/Anime_Services/Models';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';

class NoOAuth implements OAuthVerifier {
  async verify(): Promise<ExternalIdentity> {
    throw new AppError('INVALID_TOKEN', 'not used');
  }
}

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const mailer = new MemoryMailer();
let demo: Awaited<ReturnType<typeof seedDemoTitle>>;
let user = '';
let userId = '';
let adminToken = '';

type Json = Record<string, any>;
async function api(method: string, p: string, body?: unknown, token?: string, headers: Record<string, string> = {}): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api/v1${p}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}
const EG = { 'cf-ipcountry': 'EG' };
const ep = (n: number) => demo.episodes[n - 1]!.episode._id as string;

// A licensed origin: serves a real HLS package, demands HMAC-signed URLs.
const ORIGIN_SECRET = 'test-origin-signing-secret-0123456789';
let origin: ReturnType<typeof Bun.serve> | null = null;
let originHlsDir = '';
function startOrigin(port = 0) {
  origin = Bun.serve({
    port,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/health') return new Response('ok');
      if (url.pathname === '/content/embed.m3u8') return new Response('<!doctype html><html><body><iframe src="x"></iframe></body></html>', { headers: { 'content-type': 'text/html' } });
      const expires = Number(url.searchParams.get('expires'));
      const token = url.searchParams.get('token') ?? '';
      const want = createHmac('sha256', ORIGIN_SECRET).update(`${url.pathname}:${expires}`).digest('hex');
      if (token !== want || expires * 1000 < Date.now()) return new Response('forbidden', { status: 403 });
      const rel = url.pathname.replace(/^\/content\/ep2\//, '');
      if (rel.includes('..')) return new Response('bad', { status: 400 });
      const file = Bun.file(path.join(originHlsDir, rel));
      return (await file.exists()) ? new Response(file) : new Response('missing', { status: 404 });
    },
  });
  return origin.port;
}

beforeAll(async () => {
  if (!(await ffmpegAvailable())) throw new Error('ffmpeg/ffprobe are required for the streaming tests (install ffmpeg or set FFMPEG_PATH/FFPROBE_PATH)');
  await rm(mediaRoot(), { recursive: true, force: true });
  mongo = await MongoMemoryServer.create();
  await connectMongo(mongo.getUri('mangawy_stream_test'));
  await initIdentity();
  await initStreaming();
  demo = await seedDemoTitle({ episodes: 3, seconds: 12, fullEpisodes: [1], premiumEpisodes: [3], noSubtitleEpisodes: [2] });
  const app = createApp({ mailer, oauth: new NoOAuth() });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  const reg = await api('POST', '/auth/register', { username: 'viewer_one', email: 'viewer@example.com', password: 'correct-horse-1' });
  expect(reg.status).toBe(201);
  user = reg.body.accessToken;
  userId = reg.body.me.user.id;

  const step1 = await api('POST', '/admin/auth/login', { email: 'mangawyplatform@gmail.com', password: 'Owner-pass-12345' });
  const step2 = await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code: mailer.last('ADMIN_LOGIN')!.code });
  adminToken = step2.body.accessToken;
  expect(adminToken).toBeString();
}, 240_000);

afterAll(async () => {
  origin?.stop(true);
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
  await rm(mediaRoot(), { recursive: true, force: true });
});

describe('catalogue', () => {
  test('search (English and Arabic), details, seasons, episodes', async () => {
    const en = await api('GET', '/catalog/anime?q=test%20signal&lang=en');
    expect(en.status).toBe(200);
    expect(en.body.items).toHaveLength(1);
    expect(en.body.items[0].title).toBe('Mangawy Test Signal');
    expect(en.body.items[0].genres).toEqual([{ name: 'Sci-Fi', slug: 'sci-fi' }]);
    const ar = await api('GET', `/catalog/anime?q=${encodeURIComponent('إشارة')}&lang=ar`);
    expect(ar.body.items[0].title).toBe('إشارة اختبار مانجاوي');
    expect((await api('GET', '/catalog/anime?genre=sci-fi')).body.total).toBe(1);
    expect((await api('GET', '/catalog/anime?q=nothing-like-this')).body.total).toBe(0);

    const details = await api('GET', `/catalog/anime/${demo.anime._id}?lang=ar`);
    expect(details.body.title).toBe('إشارة اختبار مانجاوي');
    expect(details.body.seasons).toHaveLength(1);
    const seasons = await api('GET', `/catalog/anime/${demo.anime._id}/seasons`);
    expect(seasons.body.items[0]).toMatchObject({ number: 1, publishedEpisodes: 3 });
    const episodes = await api('GET', `/catalog/anime/${demo.anime._id}/episodes?lang=ar`);
    expect(episodes.body.items.map((e: Json) => e.number)).toEqual([1, 2, 3]);
    expect(episodes.body.items[0]).toMatchObject({ title: 'الإشارة 1', hasVideo: true, durationSeconds: 12 });
    expect(episodes.body.items[0].audioLanguages.sort()).toEqual(['ar', 'ja']);
    expect((await api('GET', '/catalog/anime/00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  test('unpublished titles are hidden', async () => {
    const hidden = await Anime.create({ title: 'Hidden Draft', format: 'TV', status: 'NOT_YET_RELEASED', is_published: false });
    expect((await api('GET', '/catalog/anime?q=hidden')).body.total).toBe(0);
    expect((await api('GET', `/catalog/anime/${hidden._id}`)).status).toBe(404);
  });
});

describe('streaming: discovery, sessions and real media', () => {
  test('playback needs sign-in', async () => {
    expect((await api('GET', `/stream/episodes/${ep(1)}/sources`)).status).toBe(401);
    expect((await api('POST', '/stream/sessions', { episodeId: ep(1) })).status).toBe(401);
  });

  test('sources are discovered, probed and ranked (no URLs leaked)', async () => {
    const r = await api('GET', `/stream/episodes/${ep(1)}/sources`, undefined, user, EG);
    expect(r.status).toBe(200);
    expect(r.body.access).toEqual({ allowed: true, type: 'FREE' });
    expect(r.body.country).toBe('EG');
    const protocols = r.body.sources.map((s: Json) => s.protocol);
    expect(protocols.sort()).toEqual(['DASH', 'HLS', 'MP4']);
    expect(r.body.sources[0].protocol).toBe('HLS');
    expect(r.body.sources.at(-1).protocol).toBe('MP4');
    const hls = r.body.sources[0];
    expect(hls.qualities.map((q: Json) => q.label)).toEqual(['720p', '360p']);
    expect(hls.audioLanguages.map((a: Json) => a.code)).toEqual(['ja', 'ar']);
    expect(hls.capabilities).toMatchObject({ sources: true, resolve: true, search: false });
    expect(JSON.stringify(r.body)).not.toContain('/playback/');
  });

  let session: Json;
  test('creates a playback session and the signed URLs serve real HLS media', async () => {
    const r = await api('POST', '/stream/sessions', { episodeId: ep(1) }, user, EG);
    expect(r.status).toBe(201);
    session = r.body;
    expect(session.source.protocol).toBe('HLS');
    expect(session.source.mimeType).toBe('application/x-mpegurl');
    expect(session.skip.intro).toEqual({ start: 0, end: 3 });
    expect(session.skip.outro).toEqual({ start: 10, end: 12 });
    expect(session.navigation).toEqual({ previousEpisodeId: null, nextEpisodeId: ep(2) });
    expect(session.subtitles.map((s: Json) => s.language)).toEqual(['ar', 'en']);
    expect(session.subtitles[0].isDefault).toBe(true);
    expect(session.alternatives.map((a: Json) => a.protocol).sort()).toEqual(['DASH', 'MP4']);

    const master = await fetch(session.source.url);
    expect(master.status).toBe(200);
    expect(master.headers.get('content-type')).toContain('mpegurl');
    expect(master.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    // Any web origin may load signed media (the token is the credential).
    const cross = await fetch(session.source.url, { headers: { origin: 'https://some-player.example' } });
    expect(cross.headers.get('access-control-allow-origin')).toBe('*');
    const preflight = await fetch(session.source.url, { method: 'OPTIONS', headers: { origin: 'https://some-player.example', 'access-control-request-method': 'GET', 'access-control-request-headers': 'range' } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    // …but the API itself keeps its origin allowlist.
    const api2 = await fetch(`${base}/api/v1/catalog/genres`, { headers: { origin: 'https://some-player.example' } });
    expect(api2.headers.get('access-control-allow-origin')).toBeNull();
    const masterText = await master.text();
    const info = parseHls(masterText);
    expect(info.qualities.map((q) => q.height)).toEqual([720, 360]);
    expect(info.audioLanguages).toEqual(['ja', 'ar']);

    const variant = await fetch(new URL('720p/index.m3u8', session.source.url));
    const variantText = await variant.text();
    expect(variantText).toContain('#EXT-X-MAP:URI="init_1.mp4"');
    const init = new Uint8Array(await (await fetch(new URL('720p/init_1.mp4', session.source.url))).arrayBuffer());
    expect(new TextDecoder().decode(init.subarray(4, 8))).toBe('ftyp');
    const seg = await fetch(new URL('720p/seg_000.m4s', session.source.url));
    expect(seg.status).toBe(200);
    const segBytes = new Uint8Array(await seg.arrayBuffer());
    expect(segBytes.length).toBeGreaterThan(10_000);
    expect(new TextDecoder().decode(segBytes.subarray(4, 8))).toMatch(/styp|moof/);

    const sub = await fetch(session.subtitles[0].url);
    expect(sub.headers.get('content-type')).toContain('text/vtt');
    expect(await sub.text()).toContain('إشارة اختبار مانجاوي — الحلقة 1');

    // The session row is the auditable authorization record.
    const row = await StreamingSession.findById(session.session.id).lean();
    expect(row).toMatchObject({ user_id: userId, status: 'ACTIVE', access_type: 'FREE', country_code: 'EG' });
    expect(row!.license_id).toBeString();
    expect(await AuditLog.exists({ action: 'playback.authorized', entity_id: session.session.id })).toBeTruthy();
  });

  test('signed URLs cannot be tampered with or used outside their scope', async () => {
    const url = new URL(session.source.url);
    const token = url.pathname.split('/')[4]!;
    expect((await fetch(`${base}/api/v1/playback/${token}/..%2F..%2Fsubs%2Far.vtt`)).status).toBe(403);
    // URL parsers fold %2E%2E into ".." before sending: the request never reaches a file.
    expect([403, 404]).toContain((await fetch(`${base}/api/v1/playback/${token}/%2E%2E/secret`)).status);
    const forged = token.slice(0, -4) + (token.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    expect((await fetch(`${base}/api/v1/playback/${forged}/master.m3u8`)).status).toBe(403);
    // A subtitle token covers that one file only.
    const subToken = new URL(session.subtitles[0].url).pathname.split('/')[4]!;
    expect((await fetch(`${base}/api/v1/playback/${subToken}/en.vtt`)).status).toBe(403);
    // Expired token.
    const claims = verifyPlayback(token);
    expect(claims.ok).toBe(true);
    const old = signPlayback({ ...(claims as { claims: any }).claims, e: Math.floor(Date.now() / 1000) - 5 });
    expect((await fetch(`${base}/api/v1/playback/${old}/master.m3u8`)).status).toBe(410);
  });

  test('manual source selection: DASH manifest and MP4 with byte ranges', async () => {
    const sources = (await api('GET', `/stream/episodes/${ep(1)}/sources`, undefined, user, EG)).body.sources;
    const dashId = sources.find((s: Json) => s.protocol === 'DASH').assetId;
    const dash = await api('POST', '/stream/sessions', { episodeId: ep(1), assetId: dashId }, user, EG);
    expect(dash.status).toBe(201);
    expect(dash.body.source.protocol).toBe('DASH');
    const mpd = await (await fetch(dash.body.source.url)).text();
    const info = parseDash(mpd);
    expect(info.audioLanguages.sort()).toEqual(['ar', 'ja']);
    expect(info.qualities.map((q) => q.height)).toEqual([720, 360]);

    const mp4Id = sources.find((s: Json) => s.protocol === 'MP4').assetId;
    const mp4 = await api('POST', '/stream/sessions', { episodeId: ep(1), assetId: mp4Id }, user, EG);
    const ranged = await fetch(mp4.body.source.url, { headers: { range: 'bytes=0-1023' } });
    expect(ranged.status).toBe(206);
    expect(new TextDecoder().decode(new Uint8Array(await ranged.arrayBuffer()).subarray(4, 8))).toBe('ftyp');
    expect((await api('POST', '/stream/sessions', { episodeId: ep(1), assetId: '00000000-0000-4000-8000-000000000000' }, user, EG)).body.error.code).toBe('STREAM_UNAVAILABLE');
  });

  test('qualities and subtitles endpoints, refresh keeps the URL, end kills it', async () => {
    const id = session.session.id;
    const q = await api('GET', `/stream/sessions/${id}/qualities`, undefined, user, EG);
    expect(q.body.qualities.map((x: Json) => x.label)).toEqual(['720p', '360p']);
    const s = await api('GET', `/stream/sessions/${id}/subtitles`, undefined, user, EG);
    expect(s.body.subtitles).toHaveLength(2);

    const refreshed = await api('POST', `/stream/sessions/${id}/refresh`, {}, user, EG);
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.source.url).toBe(session.source.url);
    expect(new Date(refreshed.body.session.expiresAt).getTime()).toBeGreaterThanOrEqual(new Date(session.session.expiresAt).getTime());
    expect((await StreamingSession.findById(id).lean())!.refresh_count).toBe(1);

    // Another account cannot touch this session.
    const other = await api('POST', '/auth/register', { username: 'viewer_two', email: 'viewer2@example.com', password: 'correct-horse-1' });
    expect((await api('POST', `/stream/sessions/${id}/refresh`, {}, other.body.accessToken, EG)).status).toBe(404);

    expect((await api('POST', `/stream/sessions/${id}/end`, {}, user)).body.status).toBe('ENDED');
    expect((await fetch(new URL('720p/seg_001.m4s', session.source.url))).status).toBe(410);
    const again = await api('POST', `/stream/sessions/${id}/refresh`, {}, user, EG);
    expect(again.status).toBe(410);
    expect(again.body.error.code).toBe('SESSION_EXPIRED');
  });

  test('an expired session is refused and its files stop working', async () => {
    const r = await api('POST', '/stream/sessions', { episodeId: ep(2) }, user, EG);
    expect(r.status).toBe(201);
    expect(r.body.subtitles).toEqual([]); // episode 2 has no subtitles: playback still works
    expect((await fetch(r.body.source.url)).status).toBe(200);
    await StreamingSession.updateOne({ _id: r.body.session.id }, { expires_at: new Date(Date.now() - 1000) });
    clearStreamingCaches();
    expect((await fetch(r.body.source.url)).status).toBe(410);
    const refreshed = await api('POST', `/stream/sessions/${r.body.session.id}/refresh`, {}, user, EG);
    expect(refreshed.body.error.code).toBe('SESSION_EXPIRED');
    expect((await StreamingSession.findById(r.body.session.id).lean())!.status).toBe('EXPIRED');
  });

  test('concurrent sessions per account are capped', async () => {
    for (let i = 0; i < 4; i++) expect((await api('POST', '/stream/sessions', { episodeId: ep(1) }, user, EG)).status).toBe(201);
    expect(await StreamingSession.countDocuments({ user_id: userId, status: 'ACTIVE' })).toBe(3);
    expect(await StreamingSession.countDocuments({ user_id: userId, end_reason: 'CONCURRENCY_LIMIT' })).toBeGreaterThan(0);
  });
});

describe('licensing, territory and subscription enforcement', () => {
  test('territory restrictions follow the license', async () => {
    const lic = await ContentLicense.findOne({ content_id: demo.anime._id }).lean();
    const patched = await api('PATCH', `/admin/streaming/licenses/${lic!._id}`, { territory_codes: ['EG', 'SA'] }, adminToken);
    expect(patched.status).toBe(200);
    const us = await api('POST', '/stream/sessions', { episodeId: ep(1) }, user, { 'cf-ipcountry': 'US' });
    expect(us.status).toBe(451);
    expect(us.body.error.code).toBe('TERRITORY_RESTRICTED');
    const unknown = await api('POST', '/stream/sessions', { episodeId: ep(1) }, user);
    expect(unknown.body.error.code).toBe('TERRITORY_RESTRICTED');
    expect((await api('POST', '/stream/sessions', { episodeId: ep(1) }, user, { 'cf-ipcountry': 'SA' })).status).toBe(201);
    expect(await AuditLog.exists({ action: 'playback.denied', actor_user_id: userId })).toBeTruthy();
    await api('PATCH', `/admin/streaming/licenses/${lic!._id}`, { territory_codes: ['WW'] }, adminToken);
  });

  test('expired or revoked licenses stop playback', async () => {
    const lic = await ContentLicense.findOne({ content_id: demo.anime._id }).lean();
    const live = await api('POST', '/stream/sessions', { episodeId: ep(1) }, user, EG);
    await api('POST', `/admin/streaming/licenses/${lic!._id}/revoke`, {}, adminToken);
    const blocked = await api('POST', '/stream/sessions', { episodeId: ep(1) }, user, EG);
    expect(blocked.status).toBe(451);
    expect(blocked.body.error.code).toBe('LICENSE_UNAVAILABLE');
    // Running sessions die on their next refresh.
    expect((await api('POST', `/stream/sessions/${live.body.session.id}/refresh`, {}, user, EG)).status).toBe(451);
    expect((await StreamingSession.findById(live.body.session.id).lean())!.status).toBe('REVOKED');
    await ContentLicense.updateOne({ _id: lic!._id }, { status: 'ACTIVE', ends_at: new Date(Date.now() - 1000) });
    clearStreamingCaches();
    expect((await api('POST', '/stream/sessions', { episodeId: ep(1) }, user, EG)).body.error.code).toBe('LICENSE_UNAVAILABLE');
    expect((await ContentLicense.findById(lic!._id).lean())!.status).toBe('EXPIRED');
    await ContentLicense.updateOne({ _id: lic!._id }, { status: 'ACTIVE', ends_at: new Date(Date.now() + 365 * 86_400_000) });
    clearStreamingCaches();
    expect((await api('POST', '/stream/sessions', { episodeId: ep(1) }, user, EG)).status).toBe(201);
  });

  test('premium episodes need an entitled subscription', async () => {
    const sources = await api('GET', `/stream/episodes/${ep(3)}/sources`, undefined, user, EG);
    expect(sources.body.access).toMatchObject({ allowed: false, reason: 'SUBSCRIPTION_REQUIRED', type: 'PREMIUM' });
    const denied = await api('POST', '/stream/sessions', { episodeId: ep(3) }, user, EG);
    expect(denied.status).toBe(402);
    expect(denied.body.error.code).toBe('SUBSCRIPTION_REQUIRED');
    const sub = await api('POST', '/admin/streaming/subscriptions', { user_id: userId, plan_id: demo.plan._id, days: 30 }, adminToken);
    expect(sub.status).toBe(201);
    const ok = await api('POST', '/stream/sessions', { episodeId: ep(3) }, user, EG);
    expect(ok.status).toBe(201);
    expect(ok.body.access.type).toBe('PREMIUM');
    expect((await StreamingSession.findById(ok.body.session.id).lean())!.subscription_id).toBe(sub.body._id);
    await api('POST', `/admin/streaming/subscriptions/${sub.body._id}/cancel`, {}, adminToken);
    expect((await api('POST', `/stream/sessions/${ok.body.session.id}/refresh`, {}, user, EG)).status).toBe(402);
  });
});

describe('providers: authorization, licensed origin, failures and fallback', () => {
  let providerId = '';
  test('a provider without a verified agreement stays disabled', async () => {
    const created = await api(
      'POST',
      '/admin/streaming/providers',
      { name: 'Licensed Origin Test', provider_type: 'DISTRIBUTOR', adapter: 'LICENSED_ORIGIN', configuration: { origin_base_url: 'http://127.0.0.1:1/content/', allowed_hosts: ['127.0.0.1'], url_signing: 'HMAC_QUERY', secret_env: 'TEST_ORIGIN_SECRET', protocols: ['HLS'] }, timeout_ms: 1500 },
      adminToken,
    );
    expect(created.status).toBe(201);
    expect(created.body.isActive).toBe(false);
    expect(created.body.capabilities).toMatchObject({ search: false, sources: true, protocols: ['HLS'] });
    providerId = created.body.id;
    const enable = await api('POST', `/admin/streaming/providers/${providerId}/enable`, {}, adminToken);
    expect(enable.status).toBe(403);
    expect(enable.body.error.details.reason).toBe('AGREEMENT_MISSING');
    // Non-commercial agreements are not enough either.
    await api('PUT', `/admin/streaming/providers/${providerId}/agreement`, { reference: 'DIST-2026-001', territories: ['WW'], distribution_types: ['STREAMING'], commercial_use: false, starts_at: new Date(Date.now() - 86_400_000), expires_at: new Date(Date.now() + 365 * 86_400_000) }, adminToken);
    expect((await api('POST', `/admin/streaming/providers/${providerId}/enable`, {}, adminToken)).body.error.details.reason).toBe('AGREEMENT_SCOPE');
    await api('PUT', `/admin/streaming/providers/${providerId}/agreement`, { reference: 'DIST-2026-001', territories: ['WW'], distribution_types: ['STREAMING'], commercial_use: true, starts_at: new Date(Date.now() - 86_400_000), expires_at: new Date(Date.now() + 365 * 86_400_000) }, adminToken);
    // Signing secret missing on the server → configuration problem.
    const noSecret = await api('POST', `/admin/streaming/providers/${providerId}/enable`, {}, adminToken);
    expect(noSecret.status).toBe(400);
    expect(noSecret.body.error.message).toContain('TEST_ORIGIN_SECRET');
  });

  test('licensed origin streams with signed URLs; HTML embed pages are rejected', async () => {
    process.env.TEST_ORIGIN_SECRET = ORIGIN_SECRET;
    const ep2Asset = await StreamingAsset.findOne({ episode_id: ep(2), protocol: 'HLS' }).lean();
    const media = await (await import('../Modules/Media_Services/Models')).MediaAsset.findById(ep2Asset!.media_asset_id).lean();
    originHlsDir = path.join(mediaRoot(), ...path.posix.dirname(media!.storage_key).split('/'));
    const port = startOrigin();
    await api('PATCH', `/admin/streaming/providers/${providerId}`, { configuration: { origin_base_url: `http://127.0.0.1:${port}/content/`, allowed_hosts: ['127.0.0.1'], url_signing: 'HMAC_QUERY', secret_env: 'TEST_ORIGIN_SECRET', health_url: `http://127.0.0.1:${port}/health`, protocols: ['HLS'] } }, adminToken);
    const enabled = await api('POST', `/admin/streaming/providers/${providerId}/enable`, {}, adminToken);
    expect(enabled.status).toBe(200);
    expect(enabled.body.health.status).toBe('HEALTHY');
    expect((await api('POST', '/admin/streaming/assets', { episode_id: ep(2), provider_id: providerId, external_asset_reference: 'https://evil.example/x.m3u8', protocol: 'HLS', language_code: 'ja' }, adminToken)).status).toBe(400);
    const asset = await api('POST', '/admin/streaming/assets', { episode_id: ep(2), provider_id: providerId, external_asset_reference: 'ep2/master.m3u8', protocol: 'HLS', language_code: 'ja', priority: 100 }, adminToken);
    expect(asset.status).toBe(201);
    const embed = await api('POST', '/admin/streaming/assets', { episode_id: ep(1), provider_id: providerId, external_asset_reference: 'embed.m3u8', protocol: 'HLS', language_code: 'ja' }, adminToken);
    // Without a license from this provider, its assets are not offered.
    let sources = await api('GET', `/stream/episodes/${ep(2)}/sources`, undefined, user, EG);
    expect(sources.body.unavailable.find((u: Json) => u.assetId === asset.body._id).reason).toBe('NO_LICENSE');
    await api('POST', '/admin/streaming/licenses', { provider_id: providerId, content_type: 'ANIME', content_id: demo.anime._id, territory_codes: ['WW'], distribution_type: 'STREAMING', starts_at: new Date(Date.now() - 1000), ends_at: new Date(Date.now() + 30 * 86_400_000), license_reference: 'DIST-2026-001/A' }, adminToken);
    clearStreamingCaches();
    sources = await api('GET', `/stream/episodes/${ep(2)}/sources`, undefined, user, EG);
    expect(sources.body.sources.map((s: Json) => s.provider.name)).toContain('Licensed Origin Test');

    const chosen = await api('POST', '/stream/sessions', { episodeId: ep(2), assetId: asset.body._id }, user, EG);
    expect(chosen.status).toBe(201);
    const url = new URL(chosen.body.source.url);
    expect(url.searchParams.get('token')).toMatch(/^[0-9a-f]{64}$/);
    expect(Number(url.searchParams.get('expires')) * 1000).toBeLessThanOrEqual(new Date(chosen.body.session.urlExpiresAt).getTime());
    const master = await fetch(url);
    expect(master.status).toBe(200);
    expect(parseHls(await master.text()).qualities.length).toBe(2);
    url.searchParams.delete('token');
    expect((await fetch(url)).status).toBe(403);

    const verify = await api('POST', `/admin/streaming/assets/${embed.body._id}/verify`, {}, adminToken);
    expect(verify.body).toMatchObject({ ok: false, kind: 'INVALID_ASSET' });
    expect(() => inspectSource('HLS', new TextEncoder().encode('<!DOCTYPE html><html></html>'))).toThrow('web page');
  });

  test('a failing provider falls back to the next source and is logged', async () => {
    origin!.stop(true);
    clearStreamingCaches();
    const sources = await api('GET', `/stream/episodes/${ep(2)}/sources`, undefined, user, EG);
    expect(sources.status).toBe(200);
    const broken = sources.body.unavailable.find((u: Json) => u.providerName === 'Licensed Origin Test' && u.protocol === 'HLS');
    expect(['UNAVAILABLE', 'TIMEOUT']).toContain(broken.reason);
    const s = await api('POST', '/stream/sessions', { episodeId: ep(2) }, user, EG);
    expect(s.status).toBe(201);
    expect(s.body.source.provider.name).toBe('Mangawy Studio');
    const failures = await api('GET', `/admin/streaming/failures?providerId=${providerId}`, undefined, adminToken);
    expect(failures.body.total).toBeGreaterThan(0);
    expect(failures.body.items[0].code).toMatch(/^STREAM_(UNAVAILABLE|TIMEOUT)$/);

    // Player-reported failure: switch to the next source.
    const fb = await api('POST', `/stream/sessions/${s.body.session.id}/fallback`, { reason: 'MEDIA_ERR_DECODE' }, user, EG);
    expect(fb.status === 201 || fb.body.error?.code === 'STREAM_UNAVAILABLE').toBe(true);
    expect((await StreamingSession.findById(s.body.session.id).lean())!.end_reason).toBe('FALLBACK');

    const list = await api('GET', '/admin/streaming/providers', undefined, adminToken);
    const p = list.body.items.find((x: Json) => x.id === providerId);
    expect(p.agreementStatus).toBe('VERIFIED');
    const health = await api('POST', `/admin/streaming/providers/${providerId}/health-check`, {}, adminToken);
    expect(health.body.status).toBe('DOWN');
    const metrics = await api('GET', '/admin/streaming/metrics', undefined, adminToken);
    expect(Object.keys(metrics.body.counters).some((k) => k.startsWith('playback_sessions_created_total'))).toBe(true);
    await api('POST', `/admin/streaming/providers/${providerId}/disable`, {}, adminToken);
  });

  test('viewers cannot reach admin endpoints', async () => {
    expect((await api('GET', '/admin/streaming/providers', undefined, user)).status).toBe(403);
    expect((await api('GET', '/admin/catalog/anime', undefined, user)).status).toBe(403);
  });
});

describe('progress and resume', () => {
  test('position sync, resume, completion, stale updates, next episode', async () => {
    await StreamingSession.updateMany({ user_id: userId }, { status: 'ENDED' });
    expect((await api('PUT', `/progress/episodes/${ep(1)}`, { positionSeconds: 5, durationSeconds: 12 }, user)).body.applied).toBe(true);
    expect((await api('GET', `/progress/episodes/${ep(1)}`, undefined, user)).body).toEqual({ positionSeconds: 5, completed: false });
    const s = await api('POST', '/stream/sessions', { episodeId: ep(1) }, user, EG);
    expect(s.body.resume).toEqual({ positionSeconds: 5, completed: false });

    const stale = await api('PUT', `/progress/episodes/${ep(1)}`, { positionSeconds: 2, durationSeconds: 12, clientUpdatedAt: new Date(Date.now() - 3600_000).toISOString() }, user);
    expect(stale.body).toMatchObject({ applied: false, reason: 'STALE_UPDATE' });
    expect((await api('GET', `/progress/episodes/${ep(1)}`, undefined, user)).body.positionSeconds).toBe(5);

    const done = await api('PUT', `/progress/episodes/${ep(1)}`, { positionSeconds: 11, durationSeconds: 12 }, user);
    expect(done.body.completed).toBe(true);
    const title = await api('GET', `/progress/anime/${demo.anime._id}`, undefined, user);
    expect(title.body.current).toMatchObject({ episodeId: ep(1), positionSeconds: 11 });
    expect(title.body.episodes.find((e: Json) => e.episodeId === ep(1)).completed).toBe(true);

    expect(s.body.navigation.nextEpisodeId).toBe(ep(2));
    const next = await api('POST', '/stream/sessions', { episodeId: s.body.navigation.nextEpisodeId }, user, EG);
    expect(next.body.navigation).toEqual({ previousEpisodeId: ep(1), nextEpisodeId: ep(3) });
    await api('PUT', `/progress/episodes/${ep(2)}`, { positionSeconds: 4, durationSeconds: 12 }, user);
    const cont = await api('GET', '/progress/continue', undefined, user);
    expect(cont.body.items[0]).toMatchObject({ animeId: demo.anime._id, episodeId: ep(2), episodeNumber: 2, positionSeconds: 4 });

    const marked = await api('POST', `/progress/episodes/${ep(2)}/complete`, {}, user);
    expect(marked.body.completed).toBe(true);
    expect((await api('GET', `/progress/episodes/${ep(2)}`, undefined, user)).body).toEqual({ positionSeconds: 0, completed: true });

    // History: every episode watched, newest first, finished ones too.
    const hist = await api('GET', '/progress/history', undefined, user);
    expect(hist.status).toBe(200);
    expect(hist.body.items.map((h: Json) => h.episodeId)).toEqual([ep(2), ep(1)]);
    expect(hist.body.items[0]).toMatchObject({ animeId: demo.anime._id, episodeNumber: 2, completed: true, completionPercentage: 100 });
    expect(typeof hist.body.items[0].animeTitle).toBe('string');
    expect(Date.parse(hist.body.items[0].watchedAt)).toBeGreaterThan(0);
  });
});

describe('admin catalogue and AniList metadata', () => {
  test('create, publish and edit episodes; duplicates are refused', async () => {
    const created = await api('POST', '/admin/catalog/anime', { title: 'Admin Made', format: 'TV', status: 'RELEASING', genres: ['Action'], translations: [{ languageCode: 'ar', title: 'من الإدارة' }] }, adminToken);
    expect(created.status).toBe(201);
    const id = created.body.anime._id;
    const season = await api('POST', `/admin/catalog/anime/${id}/seasons`, { season_number: 1 }, adminToken);
    const e1 = await api('POST', `/admin/catalog/seasons/${season.body._id}/episodes`, { episode_number: 1, title: 'One', duration_seconds: 1400, is_published: true }, adminToken);
    expect(e1.status).toBe(201);
    expect((await api('POST', `/admin/catalog/seasons/${season.body._id}/episodes`, { episode_number: 1 }, adminToken)).status).toBe(409);
    expect((await api('PATCH', `/admin/catalog/episodes/${e1.body._id}`, { intro_start_seconds: 90, intro_end_seconds: 30 }, adminToken)).status).toBe(400);
    expect((await api('PATCH', `/admin/catalog/episodes/${e1.body._id}`, { intro_start_seconds: 30, intro_end_seconds: 120 }, adminToken)).status).toBe(200);
    await api('PATCH', `/admin/catalog/anime/${id}`, { is_published: true }, adminToken);
    expect((await api('GET', `/catalog/anime?q=${encodeURIComponent('من الإدارة')}&lang=ar`)).body.total).toBe(1);
    // A published episode with no licensed video says so, instead of pretending.
    const r = await api('POST', '/stream/sessions', { episodeId: e1.body._id }, user, EG);
    expect(r.status).toBe(403);
    expect(r.body.error.details.reason).toBe('NO_ACCESS_RULE');
    await api('POST', '/admin/streaming/rules', { content_type: 'ANIME', content_id: id, access_type: 'FREE' }, adminToken);
    const none = await api('POST', '/stream/sessions', { episodeId: e1.body._id }, user, EG);
    expect(none.status).toBe(503);
    expect(none.body.error.message).toContain('No video');
    const status = await api('GET', `/admin/streaming/licensing/anime/${id}`, undefined, adminToken);
    expect(status.body.episodes[0]).toMatchObject({ number: 1, playableSources: 0 });
  });

  test('AniList import maps metadata into the catalogue (recorded AniList response)', async () => {
    // Recorded shape of a real AniList Media response (id 1: Cowboy Bebop), served by a stub fetch.
    const recorded = {
      data: {
        Media: {
          id: 1, idMal: 1, title: { romaji: 'Cowboy Bebop', english: 'Cowboy Bebop', native: 'カウボーイビバップ' }, format: 'TV', status: 'FINISHED', season: 'SPRING', seasonYear: 1998,
          episodes: 26, duration: 24, source: 'ORIGINAL', isAdult: false, genres: ['Action', 'Adventure', 'Drama', 'Sci-Fi'], averageScore: 86, popularity: 400000,
          coverImage: { extraLarge: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx1-CXtrrkMpJ8Zq.png', large: null }, bannerImage: 'https://s4.anilist.co/file/anilistcdn/media/anime/banner/1-OquNCNB6srGe.jpg',
          siteUrl: 'https://anilist.co/anime/1', startDate: { year: 1998, month: 4, day: 3 }, endDate: { year: 1999, month: 4, day: 24 }, description: 'Enter a world in the distant future.<br><br><i>(Source: test)</i>',
        },
      },
    };
    const stub = (async () => new Response(JSON.stringify(recorded), { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const first = await importFromAniList(1, stub);
    expect(first).toMatchObject({ created: true, episodesCreated: 26, title: 'Cowboy Bebop' });
    const again = await importFromAniList(1, stub);
    expect(again).toMatchObject({ created: false, episodesCreated: 0, animeId: first.animeId });
    const a = await Anime.findById(first.animeId).lean();
    expect(a).toMatchObject({ format: 'TV', status: 'FINISHED', season_year: 1998, average_score: 8.6, is_published: true, source_material: 'ORIGINAL', original_title: 'カウボーイビバップ' });
    expect(a!.synopsis).toBe('Enter a world in the distant future.\n\n(Source: test)');
    // Catalogue titles are listed with their episode records straight away (CATALOG_AUTO_PUBLISH).
    expect(await AnimeEpisode.countDocuments({ anime_id: first.animeId, is_published: true })).toBe(26);
    const mappings = await api('GET', `/admin/streaming/mappings?internalId=${first.animeId}`, undefined, adminToken);
    expect(mappings.body.items.map((m: Json) => m.sourceName).sort()).toEqual(['AniList', 'MyAnimeList']);
  });
});

describe('building blocks', () => {
  test('SSRF guards, URL references, circuit breaker, TTL cache', async () => {
    expect(hostAllowed('cdn.partner.com', ['.partner.com'])).toBe(true);
    expect(hostAllowed('partner.com.evil.io', ['.partner.com'])).toBe(false);
    expect(hostAllowed('evil.io', ['cdn.partner.com'])).toBe(false);
    const p = { configuration: { origin_base_url: 'https://cdn.partner.com/vod/' } } as any;
    expect(assetUrl(p, 'show/ep1/master.m3u8').toString()).toBe('https://cdn.partner.com/vod/show/ep1/master.m3u8');
    expect(() => assetUrl(p, '//evil.io/x')).toThrow();
    expect(() => assetUrl(p, 'https://evil.io/x')).toThrow();
    expect(() => assetUrl(p, '../../admin')).toThrow();

    let t = 0;
    const breaker = new CircuitBreaker(2, 1000, () => t);
    const boom = () => Promise.reject(new Error('x'));
    await expect(breaker.run(boom)).rejects.toThrow();
    await expect(breaker.run(boom)).rejects.toThrow();
    expect(breaker.snapshot().state).toBe('OPEN');
    await expect(breaker.run(async () => 1)).rejects.toThrow('Circuit open');
    t = 1500;
    expect(await breaker.run(async () => 1)).toBe(1);
    expect(breaker.snapshot().state).toBe('CLOSED');

    let now = 0;
    const cache = new TtlCache<number>(2, () => now);
    cache.set('a', 1, 100);
    now = 150;
    expect(cache.get('a')).toBeUndefined();
    cache.set('a', 1, 1000);
    cache.set('b', 2, 1000);
    cache.set('c', 3, 1000);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('c')).toBe(3);
  });

  test('packaged media on disk is what the database says', async () => {
    const a = await StreamingAsset.findOne({ episode_id: ep(1), protocol: 'HLS' }).lean();
    const m = await (await import('../Modules/Media_Services/Models')).MediaAsset.findById(a!.media_asset_id).lean();
    expect(m).toMatchObject({ processing_status: 'READY', media_type: 'VIDEO', height: 720, duration_seconds: 12 });
    const text = await readFile(path.join(mediaRoot(), ...m!.storage_key.split('/')), 'utf8');
    expect(text.startsWith('#EXTM3U')).toBe(true);
  });
});
