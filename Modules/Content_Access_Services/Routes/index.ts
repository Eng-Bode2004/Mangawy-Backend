import path from 'node:path/posix';
import { Readable } from 'node:stream';
import { env } from '../../../config/env';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { AppError } from '../../../common/errors';
import { apiBaseOf } from '../../../common/http';
import { logger, metrics } from '../../../infrastructure/observability';
import { authenticate, auth } from '../../Identity_Services/Middleware/authenticate';
import { authorize, requireAdminSession } from '../../Identity_Services/Middleware/authorize';
import { rateLimit } from '../../Identity_Services/Middleware/rateLimit';
import { validate } from '../../Identity_Services/Middleware/validate';
import { audit } from '../../Identity_Services/Services/audit';
import { MediaAsset } from '../../Media_Services/Models';
import { ingestSubtitle } from '../../Media_Services/Services/ingest';
import { scopeCovers, verifyPlayback } from '../../Media_Services/Services/playbackTokens';
import { assertSafeKey, isManagedBucket, localPath, signedUrl, storageProviderById } from '../../Media_Services/Services/storage';
import { MAPPED_CONTENT_TYPES } from '../../Integrations_Services/Models';
import { ACCESS_TYPES, CONTENT_PROVIDER_TYPES, CONTENT_TYPES, DISTRIBUTION_TYPES, GRANT_TYPES, PROVIDER_ADAPTERS } from '../Models';
import { countryOf } from '../Services/access';
import * as admin from '../Services/admin';
// Kawaii Feature
import { proxyFetch, ProxyError } from '../Services/kawaiiProxy';
////////////
import {
  adapterFor,
  checkProviderHealth,
  createPlaybackSession,
  endPlaybackSession,
  fallbackPlayback,
  getPlaybackSession,
  languageLabel,
  listSources,
  refreshPlaybackSession,
  streamingMetrics,
  verifyAsset,
} from '../Services/engine';

const log = logger('playback');
const MIN = 60_000;
const uuid = z.uuid();
const idParams = z.object({ id: uuid });
const lang = z.string().trim().toLowerCase().regex(/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/);
const country = z.string().trim().toUpperCase().regex(/^([A-Z]{2}|WW)$/);
const date = z.coerce.date();
const page = { page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(25) };
const byUser = (req: Request) => req.auth?.userId ?? req.ip ?? 'anon';

function playbackContext(req: Request) {
  const a = auth(req);
  return {
    userId: a.userId,
    userSessionId: a.sessionId,
    country: countryOf(req),
    ip: req.ip?.replace(/^::ffff:/, '') ?? null,
    userAgent: req.get('user-agent') ?? null,
    apiBase: apiBaseOf(req),
  };
}

/** Aborts provider work when the client goes away. */
function abortOnClose(req: Request, res: Response) {
  const ctrl = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) ctrl.abort(new DOMException('Client closed the request', 'AbortError'));
  });
  return ctrl.signal;
}

// ── /stream (signed-in viewers) ──────────────────────────────────────────
//------------------------------------------------------New Feature----------------------------------
export function streamRouter() {
  const r = Router();

  // ✅ /proxy لازم يكون قبل الـ authenticate عشان HLS.js يقدر يطلبه بدون Authorization header.
  r.get('/proxy', async (req, res) => {
    const target = req.query.url as string;
    const referer = (req.query.referer as string) || 'https://anyembed.xyz/';
    const origin = 'https://anyembed.xyz';
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

    if (!target) {
      return res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: 'url is required' } });
    }

    try {
      const upstream = await fetch(target, {
        headers: {
          'User-Agent': ua,
          'Referer': referer,
          'Origin': origin,
        },
      });

      if (!upstream.ok) {
        return res.status(upstream.status).json({
          error: { code: 'UPSTREAM_FAILED', message: `Upstream ${upstream.status}` },
        });
      }

      const contentType = upstream.headers.get('content-type') || 'application/vnd.apple.mpegurl';
      const body = await upstream.text();

      // إعادة كتابة الروابط جوه الـ m3u8 عشان تفضل تعدي على /proxy.
      const base = new URL(target);
      const baseUrl = `${base.protocol}//${base.host}${base.pathname.replace(/\/[^/]*$/, '/')}`;

      const proxied = body.replace(/^((?:https?:)?\/\/[^\s]+|\/[^\s]+)/gm, (line) => {
        if (line.startsWith('#') || line.trim() === '') return line;
        try {
          const abs = line.startsWith('http') ? line : new URL(line, baseUrl).toString();
          const params = new URLSearchParams({ url: abs, referer });
          return `/api/v1/stream/proxy?${params.toString()}`;
        } catch {
          return line;
        }
      });

      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'no-store');
      res.send(proxied);
    } catch (e) {
      res.status(502).json({ error: { code: 'UPSTREAM_UNREACHABLE', message: String(e) } });
    }
  });

  // ── Kawaii Embed Proxy ──────────────────────────────────────────────
  // Proxies partner embed pages (HTML) so they can be framed inside
  // Mangawy even when the partner sends X-Frame-Options: SAMEORIGIN.
  // Only hosts in KAWAII_PROXY_HOSTS are allowed.
  r.get('/proxy/embed', async (req, res) => {
    const target = typeof req.query.url === 'string' ? req.query.url : '';
    if (!target) {
      return res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: 'url query parameter is required' } });
    }
    const ctrl = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ctrl.abort(new DOMException('Client closed the request', 'AbortError'));
    });
    try {
      const upstream = await proxyFetch(target, ctrl.signal);
      res.status(upstream.status);
      upstream.headers.forEach((value, key) => {
        const lk = key.toLowerCase();
        if (lk === 'x-frame-options' || lk === 'content-security-policy' || lk === 'set-cookie') return;
        res.setHeader(key, value);
      });
      const buf = new Uint8Array(await upstream.arrayBuffer());
      res.end(Buffer.from(buf));
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      if (e instanceof ProxyError) {
        return res.status(e.status).json({ error: { code: e.code, message: e.message } });
      }
      res.status(502).json({ error: { code: 'PROXY_FAILED', message: (e as Error).message } });
    }
  });
  // ────────────────────────────────────────────────────────────────────

  // ✅ باقي الـ routes محمية زي ما هي.
  r.use(authenticate);
  const sessionLimit = rateLimit({ name: 'stream-session', windowMs: MIN, max: 30, keyBy: byUser });
  const refreshLimit = rateLimit({ name: 'stream-refresh', windowMs: MIN, max: 60, keyBy: byUser });

  r.get('/episodes/:episodeId/sources', validate({ params: z.object({ episodeId: uuid }) }), async (req, res) => {
    const ctx = playbackContext(req);
    const result = await listSources({ userId: ctx.userId, episodeId: req.params.episodeId as string, country: ctx.country, signal: abortOnClose(req, res) });
    res.json({
      episode: { id: result.episode._id, number: result.episode.episode_number, title: result.episode.title },
      anime: { id: result.anime._id, title: result.anime.title },
      country: result.country,
      access: result.access.allowed
          ? { allowed: true, type: result.access.accessType }
          : { allowed: false, type: result.access.accessType, reason: result.access.reason, message: result.access.message, minimumPlanId: result.access.minimumPlanId },
      sources: result.sources.map((s) => ({
        assetId: s.assetId,
        provider: { id: s.provider._id, name: s.provider.name },
        protocol: s.protocol,
        resolution: s.asset.resolution,
        qualities: s.qualities,
        audioLanguages: s.audioLanguages.map((code) => ({ code, label: languageLabel(code) })),
        capabilities: adapterFor(s.provider.adapter).capabilities(s.provider),
        rank: Math.round(s.score),
        licenseEndsAt: s.license?.ends_at ?? null,
      })),
      unavailable: result.unavailable.map(({ assetId, providerName, protocol, reason }) => ({ assetId, providerName, protocol, reason })),
    });
  });

  r.post(
      '/sessions',
      sessionLimit,
      validate({ body: z.object({ episodeId: uuid, assetId: uuid.optional(), audioLanguage: lang.optional() }) }),
      async (req, res) => {
        const info = await createPlaybackSession({ ...playbackContext(req), ...req.body, signal: abortOnClose(req, res) });
        res.status(201).json(info);
      },
  );

  r.get('/sessions/:id', refreshLimit, validate({ params: idParams }), async (req, res) => {
    res.json(await getPlaybackSession({ ...playbackContext(req), sessionId: req.params.id as string }));
  });

  r.post('/sessions/:id/refresh', refreshLimit, validate({ params: idParams }), async (req, res) => {
    res.json(await refreshPlaybackSession({ ...playbackContext(req), sessionId: req.params.id as string, signal: abortOnClose(req, res) }));
  });

  r.get('/sessions/:id/subtitles', refreshLimit, validate({ params: idParams }), async (req, res) => {
    const info = await getPlaybackSession({ ...playbackContext(req), sessionId: req.params.id as string });
    res.json({ sessionId: info.session.id, subtitles: info.subtitles });
  });

  r.get('/sessions/:id/qualities', refreshLimit, validate({ params: idParams }), async (req, res) => {
    const info = await getPlaybackSession({ ...playbackContext(req), sessionId: req.params.id as string });
    res.json({ sessionId: info.session.id, protocol: info.source.protocol, qualities: info.source.qualities, audioLanguages: info.source.audioLanguages });
  });

  r.post(
      '/sessions/:id/fallback',
      sessionLimit,
      validate({ params: idParams, body: z.object({ reason: z.string().trim().min(1).max(300) }) }),
      async (req, res) => {
        const info = await fallbackPlayback({ ...playbackContext(req), episodeId: '', sessionId: req.params.id as string, reason: req.body.reason, signal: abortOnClose(req, res) });
        res.status(201).json(info);
      },
  );

  r.post('/sessions/:id/end', validate({ params: idParams, body: z.object({ reason: z.string().trim().max(100).optional() }) }), async (req, res) => {
    res.json(await endPlaybackSession(auth(req).userId, req.params.id as string, req.body.reason ?? 'USER_ENDED'));
  });
  return r;
}
//---------------------------------------------------------------------------------------------
// ── Signed media files ───────────────────────────────────────────────────

const CONTENT_TYPES_BY_EXT: Record<string, string> = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mpd': 'application/dash+xml',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4',
  '.ts': 'video/mp2t',
  '.aac': 'audio/aac',
  '.vtt': 'text/vtt; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

const fail = (res: Response, status: number, code: string, message: string) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json({ error: { code, message } });
};

/** Streams a restricted object from the bucket (with Range support for MP4 seeking). */
async function proxyObject(req: Request, res: Response, key: string, headers: Record<string, string>) {
  const range = req.get('range');
  let upstream: globalThis.Response;
  try {
    upstream = await fetch(signedUrl(key, 300), { headers: range ? { range } : {}, signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    log.warn('Object storage read failed', { key, error: (e as Error).message });
    return fail(res, 502, 'STREAM_UNAVAILABLE', 'The video storage is not reachable. Try again.');
  }
  if (upstream.status === 404 || upstream.status === 403) {
    await upstream.body?.cancel();
    return fail(res, 404, 'NOT_FOUND', 'File not found.');
  }
  if (!upstream.ok && upstream.status !== 206) {
    await upstream.body?.cancel();
    return fail(res, 502, 'STREAM_UNAVAILABLE', 'The video storage answered with an error.');
  }
  res.status(upstream.status);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  for (const h of ['content-length', 'content-range', 'etag', 'last-modified']) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  res.setHeader('Accept-Ranges', 'bytes');
  if (!upstream.body) return res.end();
  const body = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream);
  req.on('close', () => body.destroy());
  body.on('error', () => res.destroy());
  body.pipe(res);
}

function send(res: Response, file: string, headers: Record<string, string>) {
  return new Promise<void>((resolve) => {
    res.sendFile(file, { headers, dotfiles: 'deny', acceptRanges: true, cacheControl: false, lastModified: true }, (err) => {
      if (err && !res.headersSent) fail(res, (err as { status?: number }).status === 404 || (err as { code?: string }).code === 'ENOENT' ? 404 : 500, 'NOT_FOUND', 'File not found.');
      resolve();
    });
  });
}

export function mediaRouter() {
  const r = Router();

  // GET /playback/<token>/<file inside the token's scope>
  r.get('/playback/:token/*path', async (req, res) => {
    const verified = verifyPlayback(String(req.params.token));
    if (!verified.ok) {
      metrics.inc('playback_file_denied_total', { reason: verified.reason });
      return verified.reason === 'EXPIRED' ? fail(res, 410, 'SESSION_EXPIRED', 'This playback link has expired.') : fail(res, 403, 'FORBIDDEN', 'Invalid playback link.');
    }
    const claims = verified.claims;
    const rel = ([] as string[]).concat(req.params.path as unknown as string[]).join('/');
    const key = claims.p.endsWith('/') ? claims.p + rel : rel === path.basename(claims.p) ? claims.p : '';
    try {
      assertSafeKey(key);
    } catch {
      return fail(res, 403, 'FORBIDDEN', 'Invalid playback path.');
    }
    if (!scopeCovers(claims.p, key)) return fail(res, 403, 'FORBIDDEN', 'Invalid playback path.');
    const { sessionAllowsPlayback } = await import('../Services/engine');
    if (!(await sessionAllowsPlayback(claims.sid))) {
      metrics.inc('playback_file_denied_total', { reason: 'SESSION_INACTIVE' });
      return fail(res, 410, 'SESSION_EXPIRED', 'This playback session has ended.');
    }
    const storage = await storageProviderById(claims.spid);
    if (!storage || !storage.is_active || (storage.provider_type !== 'LOCAL' && !isManagedBucket(storage))) return fail(res, 404, 'NOT_FOUND', 'File not found.');
    const ext = path.extname(key).toLowerCase();
    const remaining = Math.max(0, claims.e - Math.floor(Date.now() / 1000));
    const isManifest = ext === '.m3u8' || ext === '.mpd' || ext === '.vtt';
    metrics.inc('playback_file_requests_total', { type: ext.slice(1) || 'other' });
    if (storage.provider_type !== 'LOCAL') {
      // Manifests and subtitles always come through here (their relative links
      // must keep pointing at this signed path); segments too, unless redirect mode.
      if (!isManifest && env.storage.delivery === 'redirect') {
        res.setHeader('Cache-Control', 'private, no-store');
        return res.redirect(302, signedUrl(key, Math.min(remaining, 3600)));
      }
      return proxyObject(req, res, key, {
        'Content-Type': CONTENT_TYPES_BY_EXT[ext] ?? 'application/octet-stream',
        'Cache-Control': isManifest ? 'private, no-cache' : `private, max-age=${Math.min(3600, remaining)}`,
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
      });
    }
    await send(res, localPath(key), {
      'Content-Type': CONTENT_TYPES_BY_EXT[ext] ?? 'application/octet-stream',
      'Cache-Control': isManifest ? 'private, no-cache' : `private, max-age=${Math.min(3600, remaining)}`,
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  // Public images kept in LOCAL storage (covers, thumbnails).
  r.get('/media/public/*path', async (req, res) => {
    const key = ([] as string[]).concat(req.params.path as unknown as string[]).join('/');
    try {
      assertSafeKey(key);
    } catch {
      return fail(res, 404, 'NOT_FOUND', 'File not found.');
    }
    const asset = await MediaAsset.findOne({ storage_key: key, visibility: 'PUBLIC', processing_status: 'READY' }, { storage_provider_id: 1, mime_type: 1 }).lean();
    const storage = asset ? await storageProviderById(asset.storage_provider_id) : null;
    if (!asset || storage?.provider_type !== 'LOCAL') return fail(res, 404, 'NOT_FOUND', 'File not found.');
    await send(res, localPath(key), { 'Content-Type': asset.mime_type, 'Cache-Control': 'public, max-age=86400', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff' });
  });

  log.debug('media routes ready');
  return r;
}

// ── /admin/streaming ─────────────────────────────────────────────────────

const providerConfig = z
    .object({
      origin_base_url: z.url().optional(),
      allowed_hosts: z.array(z.string().trim().toLowerCase().regex(/^\.?[a-z0-9.-]+(:\d+)?$/)).max(20).optional(),
      health_url: z.url().optional(),
      url_signing: z.enum(['NONE', 'HMAC_QUERY']).optional(),
      secret_env: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/).optional(),
      languages: z.array(lang).max(20).optional(),
      protocols: z.array(z.enum(['HLS', 'DASH', 'MP4'])).max(3).optional(),
    })
    .strict();

const providerBody = z.object({
  name: z.string().trim().min(2).max(255),
  provider_type: z.enum(CONTENT_PROVIDER_TYPES),
  adapter: z.enum(PROVIDER_ADAPTERS),
  website_url: z.url().nullable().optional(),
  contact_email: z.email().nullable().optional(),
  configuration: providerConfig.optional(),
  timeout_ms: z.number().int().min(500).max(60_000).optional(),
  max_concurrency: z.number().int().min(1).max(500).optional(),
  priority: z.number().int().min(0).max(100).optional(),
});

const agreementBody = z.object({
  reference: z.string().trim().min(3).max(255),
  territories: z.array(country).min(1).max(250),
  distribution_types: z.array(z.enum(DISTRIBUTION_TYPES)).min(1),
  commercial_use: z.boolean(),
  starts_at: date,
  expires_at: date,
  notes: z.string().trim().max(2000).nullable().optional(),
});

const licenseBody = z.object({
  provider_id: uuid,
  content_type: z.enum(CONTENT_TYPES),
  content_id: uuid,
  territory_codes: z.array(country).min(1).max(250),
  distribution_type: z.enum(DISTRIBUTION_TYPES),
  starts_at: date,
  ends_at: date,
  license_reference: z.string().trim().min(2).max(255),
  status: z.enum(['PENDING', 'ACTIVE']).optional(),
});

export function adminStreamingRouter() {
  const r = Router();
  r.use(authenticate, requireAdminSession, authorize('admin:access'));
  const streaming = authorize('streaming:manage');
  const licenses = authorize('licenses:manage');
  const adminId = (req: Request) => auth(req).userId;

  r.get('/providers', streaming, async (_req, res) => res.json({ items: await admin.listProviders() }));
  r.get('/providers/:id', streaming, validate({ params: idParams }), async (req, res) => res.json(await admin.getProvider(req.params.id as string)));
  r.post('/providers', streaming, validate({ body: providerBody }), async (req, res) => {
    const p = await admin.createProvider(req.body);
    await audit(req, { action: 'streaming.provider_create', targetType: 'content_provider', targetId: p.id, details: { name: p.name, adapter: p.adapter } });
    res.status(201).json(p);
  });
  r.patch('/providers/:id', streaming, validate({ params: idParams, body: providerBody.partial().omit({ adapter: true }) }), async (req, res) => {
    const { after } = await admin.updateProvider(req.params.id as string, req.body);
    await audit(req, { action: 'streaming.provider_update', targetType: 'content_provider', targetId: after.id, details: { fields: Object.keys(req.body) } });
    res.json(after);
  });
  r.put('/providers/:id/agreement', licenses, validate({ params: idParams, body: agreementBody }), async (req, res) => {
    const { after } = await admin.recordAgreement(req.params.id as string, { ...req.body, notes: req.body.notes ?? null }, adminId(req));
    await audit(req, { action: 'streaming.agreement_verified', targetType: 'content_provider', targetId: after.id, details: { reference: req.body.reference, territories: req.body.territories, expiresAt: req.body.expires_at, commercialUse: req.body.commercial_use } });
    res.json(after);
  });
  r.post('/providers/:id/enable', licenses, validate({ params: idParams }), async (req, res) => {
    const out = await admin.setProviderActive(req.params.id as string, true);
    await audit(req, { action: 'streaming.provider_enabled', targetType: 'content_provider', targetId: out.provider.id, details: { health: out.health?.status } });
    res.json(out);
  });
  r.post('/providers/:id/disable', streaming, validate({ params: idParams }), async (req, res) => {
    const out = await admin.setProviderActive(req.params.id as string, false);
    await audit(req, { action: 'streaming.provider_disabled', targetType: 'content_provider', targetId: out.provider.id });
    res.json(out);
  });
  r.post('/providers/:id/health-check', streaming, validate({ params: idParams }), async (req, res) => res.json(await checkProviderHealth(req.params.id as string)));
  r.get('/failures', streaming, validate({ query: z.object({ providerId: uuid.optional(), ...page }) }), async (_req, res) => res.json(await admin.providerFailures(res.locals.query)));
  r.get('/metrics', streaming, async (_req, res) => res.json(streamingMetrics()));

  r.get('/licenses', licenses, validate({ query: z.object({ providerId: uuid.optional(), contentId: uuid.optional(), status: z.enum(['PENDING', 'ACTIVE', 'EXPIRED', 'REVOKED']).optional(), ...page }) }), async (_req, res) =>
      res.json(await admin.listLicenses(res.locals.query)),
  );
  r.post('/licenses', licenses, validate({ body: licenseBody }), async (req, res) => {
    const l = await admin.createLicense(req.body);
    await audit(req, { action: 'streaming.license_create', targetType: 'content_license', targetId: l._id, details: { provider: l.provider_id, content: `${l.content_type}:${l.content_id}`, territories: l.territory_codes, endsAt: l.ends_at, reference: l.license_reference } });
    res.status(201).json(l);
  });
  r.patch(
      '/licenses/:id',
      licenses,
      validate({ params: idParams, body: licenseBody.pick({ territory_codes: true, starts_at: true, ends_at: true, license_reference: true }).partial().extend({ status: z.enum(['PENDING', 'ACTIVE', 'EXPIRED', 'REVOKED']).optional() }) }),
      async (req, res) => {
        const { after } = await admin.updateLicense(req.params.id as string, req.body);
        await audit(req, { action: 'streaming.license_update', targetType: 'content_license', targetId: after._id, details: req.body });
        res.json(after);
      },
  );
  r.post('/licenses/:id/revoke', licenses, validate({ params: idParams }), async (req, res) => {
    const { after } = await admin.updateLicense(req.params.id as string, { status: 'REVOKED' });
    await audit(req, { action: 'streaming.license_revoke', targetType: 'content_license', targetId: after._id });
    res.json(after);
  });
  r.get('/licensing/anime/:id', licenses, validate({ params: idParams }), async (req, res) => res.json(await admin.licensingStatus(req.params.id as string)));

  r.get('/episodes/:id/assets', streaming, validate({ params: idParams }), async (req, res) => res.json(await admin.listAssets(req.params.id as string)));
  r.post(
      '/assets',
      streaming,
      validate({ body: z.object({ episode_id: uuid, provider_id: uuid, external_asset_reference: z.string().trim().min(1).max(2048), protocol: z.enum(['HLS', 'DASH', 'MP4', 'EMBED']), language_code: lang, resolution: z.string().max(20).nullable().optional(), priority: z.number().int().min(0).max(100).optional() }) }),
      async (req, res) => {
        const a = await admin.createExternalAsset(req.body);
        await audit(req, { action: 'streaming.asset_create', targetType: 'streaming_asset', targetId: a._id, details: { episode: a.episode_id, provider: a.provider_id, protocol: a.protocol } });
        res.status(201).json(a);
      },
  );
  r.patch('/assets/:id', streaming, validate({ params: idParams, body: z.object({ is_active: z.boolean().optional(), priority: z.number().int().min(0).max(100).optional() }) }), async (req, res) => {
    const { after } = await admin.updateAsset(req.params.id as string, req.body);
    await audit(req, { action: 'streaming.asset_update', targetType: 'streaming_asset', targetId: after._id, details: req.body });
    res.json(after);
  });
  r.post('/assets/:id/verify', streaming, validate({ params: idParams }), async (req, res) => res.json(await verifyAsset(req.params.id as string)));

  r.post(
      '/episodes/:id/subtitles',
      streaming,
      validate({ params: idParams, body: z.object({ language_code: lang, content: z.string().min(10).max(1_000_000), filename: z.string().max(255).optional(), is_default: z.boolean().optional(), is_official: z.boolean().optional() }) }),
      async (req, res) => {
        const s = await ingestSubtitle({ episodeId: req.params.id as string, content: req.body.content, filename: req.body.filename, languageCode: req.body.language_code, isDefault: req.body.is_default, isOfficial: req.body.is_official, uploadedBy: adminId(req) });
        await audit(req, { action: 'streaming.subtitle_upload', targetType: 'subtitle', targetId: s._id, details: { episode: s.episode_id, language: s.language_code } });
        res.status(201).json(s);
      },
  );
  r.delete('/subtitles/:id', streaming, validate({ params: idParams }), async (req, res) => {
    const s = await admin.deleteSubtitle(req.params.id as string);
    await audit(req, { action: 'streaming.subtitle_delete', targetType: 'subtitle', targetId: s._id });
    res.json({ deleted: true });
  });


  r.get('/rules', licenses, validate({ query: z.object({ contentId: uuid.optional() }) }), async (_req, res) => res.json({ items: await admin.listRules(res.locals.query.contentId) }));
  r.post(
      '/rules',
      licenses,
      validate({ body: z.object({ content_type: z.enum(CONTENT_TYPES), content_id: uuid, access_type: z.enum(ACCESS_TYPES), minimum_plan_id: uuid.nullable().optional(), available_from: date.nullable().optional(), available_until: date.nullable().optional() }) }),
      async (req, res) => {
        const rule = await admin.createRule(req.body);
        await audit(req, { action: 'streaming.rule_create', targetType: 'content_access_rule', targetId: rule._id, details: { content: `${rule.content_type}:${rule.content_id}`, access: rule.access_type } });
        res.status(201).json(rule);
      },
  );
  r.patch('/rules/:id', licenses, validate({ params: idParams, body: z.object({ is_active: z.boolean().optional(), available_from: date.nullable().optional(), available_until: date.nullable().optional(), minimum_plan_id: uuid.nullable().optional() }) }), async (req, res) => {
    const { after } = await admin.updateRule(req.params.id as string, req.body);
    await audit(req, { action: 'streaming.rule_update', targetType: 'content_access_rule', targetId: after._id, details: req.body });
    res.json(after);
  });
  r.post('/grants', licenses, validate({ body: z.object({ user_id: uuid, content_type: z.enum(CONTENT_TYPES), content_id: uuid, grant_type: z.enum(GRANT_TYPES), expires_at: date.nullable().optional() }) }), async (req, res) => {
    const g = await admin.createGrant(req.body);
    await audit(req, { action: 'streaming.grant_create', targetType: 'content_access_grant', targetId: g._id, details: { user: g.user_id, content: `${g.content_type}:${g.content_id}`, type: g.grant_type } });
    res.status(201).json(g);
  });
  r.post('/grants/:id/revoke', licenses, validate({ params: idParams }), async (req, res) => {
    const g = await admin.revokeGrant(req.params.id as string);
    await audit(req, { action: 'streaming.grant_revoke', targetType: 'content_access_grant', targetId: g._id });
    res.json(g);
  });

  r.get('/mappings', streaming, validate({ query: z.object({ internalId: uuid.optional(), sourceId: uuid.optional() }) }), async (_req, res) => res.json(await admin.listMappings(res.locals.query)));
  r.post(
      '/mappings',
      streaming,
      validate({ body: z.object({ source_id: uuid, content_type: z.enum(MAPPED_CONTENT_TYPES), internal_content_id: uuid, external_id: z.string().trim().min(1).max(255), external_url: z.url().nullable().optional() }) }),
      async (req, res) => {
        const m = await admin.createMapping(req.body);
        await audit(req, { action: 'streaming.mapping_create', targetType: 'external_content_id', targetId: m._id, details: { source: m.source_id, external: m.external_id } });
        res.status(201).json(m);
      },
  );
  r.delete('/mappings/:id', streaming, validate({ params: idParams }), async (req, res) => {
    const m = await admin.deleteMapping(req.params.id as string);
    await audit(req, { action: 'streaming.mapping_delete', targetType: 'external_content_id', targetId: m._id });
    res.json({ deleted: true });
  });

  r.get('/plans', licenses, async (_req, res) => res.json({ items: await admin.listPlans() }));
  r.post(
      '/plans',
      licenses,
      validate({ body: z.object({ name: z.string().trim().min(2).max(100), description: z.string().max(2000).nullable().optional(), billing_interval: z.enum(['MONTHLY', 'QUARTERLY', 'YEARLY']), price_amount_minor: z.number().int().min(0), currency_code: z.string().length(3), trial_days: z.number().int().min(0).max(365).optional(), tier: z.number().int().min(0).max(100) }) }),
      async (req, res) => {
        const p = await admin.createPlan(req.body);
        await audit(req, { action: 'subscription.plan_create', targetType: 'subscription_plan', targetId: p._id, details: { name: p.name } });
        res.status(201).json(p);
      },
  );
  r.post('/subscriptions', licenses, validate({ body: z.object({ user_id: uuid, plan_id: uuid, days: z.number().int().min(1).max(3660) }) }), async (req, res) => {
    const s = await admin.grantSubscription(req.body);
    await audit(req, { action: 'subscription.manual_grant', targetType: 'subscription', targetId: s._id, details: { user: s.user_id, plan: s.plan_id, until: s.current_period_end } });
    res.status(201).json(s);
  });
  r.post('/subscriptions/:id/cancel', licenses, validate({ params: idParams }), async (req, res) => {
    const s = await admin.cancelSubscription(req.params.id as string);
    await audit(req, { action: 'subscription.cancel', targetType: 'subscription', targetId: s._id });
    res.json(s);
  });
  r.use((_req, _res, next) => next(new AppError('NOT_FOUND', 'No such streaming admin route.')));
  return r;
}