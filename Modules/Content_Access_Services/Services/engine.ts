// The streaming orchestrator: finds the sources for an episode, probes them
// through their provider adapters (with timeouts, retries, circuit breakers
// and concurrency limits), ranks them, resolves the best one into a
// short-lived playback session, refreshes and ends sessions, and falls back to
// the next source when one fails.
import { randomUUID } from 'node:crypto';
import path from 'node:path/posix';
import { env } from '../../../config/env';
import { AppError, notFound } from '../../../common/errors';
import { CircuitBreaker, Semaphore, TtlCache, retry, withTimeout } from '../../../common/resilience';
import { logger, metrics } from '../../../infrastructure/observability';
import { Anime, AnimeEpisode, AnimeSeason, type IAnime, type IAnimeEpisode, type IAnimeSeason } from '../../Anime_Services/Models';
import { clearVideoAvailability } from '../../Anime_Services/Services/catalog';
import { recordAudit, recordError } from '../../Audit_Services';
import { MediaAsset, type IMediaAsset } from '../../Media_Services/Models';
import { signPlayback } from '../../Media_Services/Services/playbackTokens';
import { remoteUrl, storageProviderById } from '../../Media_Services/Services/storage';
import { orderedEpisodes, resumePoint } from '../../Progress_Services/Services/progress';
import {
  ContentProvider,
  StreamingAsset,
  StreamingSession,
  Subtitle,
  type IContentLicense,
  type IContentProvider,
  type IStreamingAsset,
  type IStreamingSession,
  type ProviderAdapterKey,
  type QualityLevel,
  type StreamProtocol,
} from '../Models';
import { evaluateAccess, licenseFor, type AccessDecision, type LicenseProblem } from './access';
import { licensedOriginAdapter } from './providers/licensedOrigin';
import { mangawyStorageAdapter } from './providers/mangawyStorage';
import { partnerEmbedAdapter } from './providers/partnerEmbed';
import { classify, StreamError, type AdapterContext, type ResolvedStream, type SourceProbe, type StreamingProviderAdapter } from './providers/types';

const log = logger('streaming');

// ── Provider registry and runtime protection ─────────────────────────────

const ADAPTERS: Record<ProviderAdapterKey, StreamingProviderAdapter> = {
  MANGAWY_STORAGE: mangawyStorageAdapter,
  LICENSED_ORIGIN: licensedOriginAdapter,
  PARTNER_EMBED: partnerEmbedAdapter,
};

export const adapterFor = (key: ProviderAdapterKey) => ADAPTERS[key];

interface Runtime {
  breaker: CircuitBreaker;
  semaphore: Semaphore;
}
const runtimes = new Map<string, Runtime>();

function runtime(p: IContentProvider): Runtime {
  let rt = runtimes.get(p._id);
  if (!rt) {
    rt = { breaker: new CircuitBreaker(5, 30_000), semaphore: new Semaphore(p.max_concurrency) };
    runtimes.set(p._id, rt);
  }
  rt.semaphore.setMax(p.max_concurrency);
  return rt;
}

export function providerRuntime(p: IContentProvider) {
  const rt = runtime(p);
  return { breaker: rt.breaker.snapshot(), queued: rt.semaphore.pending };
}

export function resetProviderRuntime(providerId: string) {
  runtimes.get(providerId)?.breaker.reset();
  probeCache.deletePrefix('');
}

/**
 * Every provider call goes through here: concurrency limit → circuit breaker →
 * retries with backoff (transient errors only) → per-provider timeout with
 * cancellation. Failures are classified, counted and logged to application_errors.
 */
export async function callProvider<T>(
    p: IContentProvider,
    op: string,
    fn: (ctx: AdapterContext) => Promise<T>,
    opts: { signal?: AbortSignal; retries?: number; meta?: Record<string, unknown>; userId?: string | null } = {},
): Promise<T> {
  const rt = runtime(p);
  const started = performance.now();
  const labels = { provider: p.name, op };
  try {
    const out = await rt.semaphore.use(
        () =>
            rt.breaker.run(
                () =>
                    retry(
                        () =>
                            withTimeout(
                                p.timeout_ms,
                                (signal) => fn({ provider: p, signal, now: new Date() }).catch((e) => Promise.reject(classify(e))),
                                opts.signal,
                            ).catch((e) => Promise.reject(classify(e))),
                        { retries: opts.retries ?? 1, baseMs: 150, isRetryable: (e) => e instanceof StreamError && e.retryable, signal: opts.signal },
                    ),
                (e) => classify(e).providerFault,
            ),
        opts.signal,
    );
    metrics.inc('provider_calls_total', { ...labels, outcome: 'ok' });
    metrics.observe('provider_call_ms', performance.now() - started, labels);
    return out;
  } catch (e) {
    const se = classify(e);
    metrics.inc('provider_calls_total', { ...labels, outcome: se.kind });
    metrics.observe('provider_call_ms', performance.now() - started, labels);
    if (se.kind !== 'CANCELLED') {
      log.warn('provider call failed', { provider: p.name, providerId: p._id, op, kind: se.kind, error: se.message, ...opts.meta });
      void recordError({ code: `STREAM_${se.kind}`, service: 'streaming', message: se.message, userId: opts.userId ?? null, metadata: { provider_id: p._id, provider_name: p.name, op, ...opts.meta } });
    }
    throw se;
  }
}

// ── Catalogue context (cached) ───────────────────────────────────────────

const metaCache = new TtlCache<unknown>(5000);
const META_TTL = 30_000;

export function invalidateCatalogCache() {
  metaCache.clear();
}

export interface EpisodeContext {
  episode: IAnimeEpisode;
  season: IAnimeSeason;
  anime: IAnime;
}

/** `userId`: a creator, or whoever reviews them, may open the creator's episodes before they are public. */
export async function episodeContext(episodeId: string, userId?: string): Promise<EpisodeContext> {
  const ctx = (await metaCache.wrap(`ep:${episodeId}`, META_TTL, async () => {
    const episode = await AnimeEpisode.findById(episodeId).lean();
    if (!episode) return null;
    const [season, anime] = await Promise.all([AnimeSeason.findById(episode.anime_season_id).lean(), Anime.findById(episode.anime_id).lean()]);
    return season && anime ? { episode, season, anime } : null;
  })) as EpisodeContext | null;
  if (!ctx) throw notFound('Episode');
  if (!ctx.episode.is_published || !ctx.anime.is_published) {
    const { mayPreview } = await import('../../Creator_Services/Services/publishing');
    if (!userId || !(await mayPreview(userId, ctx.anime._id))) throw notFound('Episode');
  }
  return ctx;
}

async function navigation(animeId: string, episodeId: string) {
  const list = (await metaCache.wrap(`order:${animeId}`, META_TTL, () => orderedEpisodes(animeId))) as { _id: string }[];
  const i = list.findIndex((e) => e._id === episodeId);
  return { previousEpisodeId: i > 0 ? list[i - 1]!._id : null, nextEpisodeId: i >= 0 && i < list.length - 1 ? list[i + 1]!._id : null };
}

// ── Source discovery ─────────────────────────────────────────────────────

const probeCache = new TtlCache<SourceProbe | { failed: StreamError['kind']; message: string }>(5000);
const PROBE_OK_TTL = 60_000;
const PROBE_FAIL_TTL = 15_000;

export interface SourceOption {
  assetId: string;
  provider: IContentProvider;
  asset: IStreamingAsset;
  media: IMediaAsset | null;
  license: IContentLicense;
  protocol: StreamProtocol;
  qualities: QualityLevel[];
  audioLanguages: string[];
  manifestSubtitleLanguages: string[];
  score: number;
}

export type UnavailableReason = LicenseProblem | 'PROVIDER_INACTIVE' | 'PROTOCOL_UNSUPPORTED' | StreamError['kind'];

export interface SourcesResult extends EpisodeContext {
  access: AccessDecision;
  country: string | null;
  sources: SourceOption[];
  unavailable: { assetId: string; providerName: string | null; protocol: StreamProtocol; reason: UnavailableReason; message?: string }[];
}

// Mangawy's own player first; a partner's embedded player when nothing else plays.
const PROTOCOL_SCORE: Record<StreamProtocol, number> = { HLS: 30, DASH: 28, MP4: 10, EMBED: 2, OTHER: 0 };

function scoreOf(p: IContentProvider, a: IStreamingAsset, probe: SourceProbe) {
  const rt = runtime(p).breaker.snapshot();
  const top = probe.qualities[0]?.height ?? 0;
  return (
      PROTOCOL_SCORE[probe.protocol] +
      Math.min(top, 2160) / 60 +
      probe.qualities.length * 2 +
      p.priority / 5 +
      a.priority / 10 -
      a.consecutive_failures * 8 -
      (rt.state === 'HALF_OPEN' ? 10 : 0) +
      (p.health.status === 'HEALTHY' ? 4 : p.health.status === 'DOWN' ? -20 : 0)
  );
}

//--------------------------------------------------------New Feature ------------------------
async function probeAsset(p: IContentProvider, a: IStreamingAsset, media: IMediaAsset | null, signal?: AbortSignal, userId?: string) {

  if (a.protocol === 'EMBED') {
    return {
      protocol: 'EMBED' as StreamProtocol,
      qualities: [],
      audioLanguages: a.audio_languages.length ? a.audio_languages : [a.language_code],
      manifestSubtitleLanguages: [],
    } satisfies SourceProbe;
  }

  const cached = probeCache.get(a._id);
  if (cached) {
    if ('failed' in cached) throw new StreamError(cached.failed, cached.message);
    return cached;
  }
  try {
    const probe = await callProvider(p, 'probe', (ctx) => adapterFor(p.adapter).probe(ctx, a, media), { signal, userId, meta: { asset_id: a._id, episode_id: a.episode_id } });
    probeCache.set(a._id, probe, PROBE_OK_TTL);
    if (a.availability !== 'AVAILABLE' || a.consecutive_failures) {
      await StreamingAsset.updateOne({ _id: a._id }, { availability: 'AVAILABLE', consecutive_failures: 0, last_checked_at: new Date(), qualities: probe.qualities, audio_languages: probe.audioLanguages });
    }
    return probe;
  } catch (e) {
    const se = classify(e);
    if (se.kind !== 'CANCELLED') {
      probeCache.set(a._id, { failed: se.kind, message: se.message }, PROBE_FAIL_TTL);
      await markAssetFailure(a._id, se);
    }
    throw se;
  }
}
//---------------------------------------------------------------------------------------------------
async function markAssetFailure(assetId: string, se: StreamError) {
  probeCache.delete(assetId);
  const hard = se.kind === 'NOT_FOUND' || se.kind === 'INVALID_ASSET' || se.kind === 'UNSAFE_URL';
  await StreamingAsset.updateOne({ _id: assetId }, { $inc: { consecutive_failures: 1 }, $set: { last_checked_at: new Date(), ...(hard ? { availability: 'UNAVAILABLE' } : {}) } });
}

/** All sources for an episode, with the viewer's access decision. No URLs. */
export async function listSources(input: { userId: string; episodeId: string; country: string | null; signal?: AbortSignal; now?: Date }): Promise<SourcesResult> {
  const now = input.now ?? new Date();
  const ctx = await episodeContext(input.episodeId, input.userId);
  const access = await evaluateAccess(input.userId, ctx.episode._id, ctx.anime._id, now);
  const assets = await StreamingAsset.find({ episode_id: ctx.episode._id, is_active: true }).lean();
  const [providers, media] = await Promise.all([
    ContentProvider.find({ _id: { $in: [...new Set(assets.map((a) => a.provider_id))] } }).lean(),
    MediaAsset.find({ _id: { $in: assets.map((a) => a.media_asset_id).filter(Boolean) } }).lean(),
  ]);
  const providerById = new Map(providers.map((p) => [p._id, p]));
  const mediaById = new Map(media.map((m) => [m._id, m]));
  const unavailable: SourcesResult['unavailable'] = [];

  const probed = await Promise.all(
      assets.map(async (a): Promise<SourceOption | null> => {
        const p = providerById.get(a.provider_id);
        const miss = (reason: UnavailableReason, message?: string) => {
          unavailable.push({ assetId: a._id, providerName: p?.name ?? null, protocol: a.protocol, reason, message });
          return null;
        };
        if (!p || !p.is_active) return miss('PROVIDER_INACTIVE');
        const caps = adapterFor(p.adapter).capabilities(p);
        if (!caps.sources || !caps.protocols.includes(a.protocol)) return miss('PROTOCOL_UNSUPPORTED');
        // A license row is used for territory/country gating when present, but a
        // missing license no longer hides the source: a pasted link plays as-is.
        const lic = await licenseFor(p, ctx.episode._id, ctx.anime._id, input.country, now);
        const license = lic.ok ? lic.license : null;
        try {
          const probe = await probeAsset(p, a, a.media_asset_id ? (mediaById.get(a.media_asset_id) ?? null) : null, input.signal, input.userId);
          return {
            assetId: a._id,
            provider: p,
            asset: a,
            media: a.media_asset_id ? (mediaById.get(a.media_asset_id) ?? null) : null,
            license: license as IContentLicense,
            protocol: probe.protocol,
            qualities: probe.qualities,
            audioLanguages: probe.audioLanguages,
            manifestSubtitleLanguages: probe.manifestSubtitleLanguages,
            score: scoreOf(p, a, probe),
          };
        } catch (e) {
          const se = classify(e);
          if (se.kind === 'CANCELLED') throw se;
          return miss(se.kind, se.message);
        }
      }),
  );
  const sources = probed.filter((s): s is SourceOption => !!s).sort((a, b) => b.score - a.score);
  return { ...ctx, access, country: input.country, sources, unavailable };
}

/** The error to show when nothing can be played. */
function noSourceError(r: SourcesResult): AppError {
  const reasons = r.unavailable.map((u) => u.reason);
  const details = { unavailable: r.unavailable.map(({ assetId, providerName, protocol, reason }) => ({ assetId, providerName, protocol, reason })) };
  if (!reasons.length) return new AppError('STREAM_UNAVAILABLE', 'No video is available for this episode yet.', { details });
  if (reasons.every((x) => x === 'TERRITORY' || x === 'COUNTRY_UNKNOWN')) {
    return new AppError('TERRITORY_RESTRICTED', reasons.includes('COUNTRY_UNKNOWN') ? 'We could not confirm your country, so this episode cannot play.' : 'This episode is not available in your country.', { details });
  }
  const licensing: UnavailableReason[] = ['NO_LICENSE', 'LICENSE_EXPIRED', 'LICENSE_NOT_STARTED', 'AGREEMENT_MISSING', 'AGREEMENT_EXPIRED', 'AGREEMENT_SCOPE', 'TERRITORY', 'COUNTRY_UNKNOWN', 'PROVIDER_INACTIVE'];
  if (reasons.every((x) => licensing.includes(x))) return new AppError('LICENSE_UNAVAILABLE', 'This episode is not licensed for streaming right now.', { details });
  return new AppError('STREAM_UNAVAILABLE', 'The video sources for this episode are not responding. Try again shortly.', { details });
}

function accessError(a: Extract<AccessDecision, { allowed: false }>): AppError {
  const code = a.reason === 'SUBSCRIPTION_REQUIRED' ? 'SUBSCRIPTION_REQUIRED' : 'FORBIDDEN';
  return new AppError(code, a.message, { details: { reason: a.reason, accessType: a.accessType, minimumPlanId: a.minimumPlanId } });
}

// ── Playback sessions ────────────────────────────────────────────────────

const LANGUAGE_LABELS: Record<string, string> = { ar: 'العربية', en: 'English', ja: '日本語', fr: 'Français', es: 'Español', zh: '中文', ko: '한국어', de: 'Deutsch', und: 'Original' };
export const languageLabel = (code: string) => LANGUAGE_LABELS[code] ?? code;

export interface PlaybackInput {
  userId: string;
  userSessionId: string;
  episodeId: string;
  assetId?: string;
  audioLanguage?: string;
  country: string | null;
  ip: string | null;
  userAgent: string | null;
  apiBase: string;
  signal?: AbortSignal;
  excludeAssetIds?: string[];
}

const minDate = (...ds: Date[]) => new Date(Math.min(...ds.map((d) => d.getTime())));

function urlExpiry(now: Date, option: { license: IContentLicense; provider: IContentProvider }) {
  const caps = [
    new Date(now.getTime() + env.streaming.urlMaxAgeSeconds * 1000),
    option.license?.ends_at ?? new Date(now.getTime() + 10 * 365 * 86400_000),
    option.provider.agreement?.expires_at ?? new Date(now.getTime() + 10 * 365 * 86400_000),
  ];
  return minDate(...caps);
}

async function enforceSessionLimit(userId: string, now: Date) {
  await StreamingSession.updateMany({ user_id: userId, status: 'ACTIVE', expires_at: { $lte: now } }, { status: 'EXPIRED', ended_at: now, end_reason: 'TIMED_OUT' });
  const active = await StreamingSession.find({ user_id: userId, status: 'ACTIVE' }, { _id: 1 }).sort({ started_at: 1 }).lean();
  const excess = active.length - env.streaming.maxSessionsPerUser + 1;
  if (excess > 0) {
    await StreamingSession.updateMany({ _id: { $in: active.slice(0, excess).map((s) => s._id) } }, { status: 'ENDED', ended_at: now, end_reason: 'CONCURRENCY_LIMIT' });
  }
}

async function subtitleTracks(episodeId: string, session: { _id: string; url_expires_at: Date }, apiBase: string) {
  const subs = await Subtitle.find({ episode_id: episodeId }).sort({ is_default: -1, language_code: 1 }).lean();
  const media = await MediaAsset.find({ _id: { $in: subs.map((s) => s.media_asset_id) }, processing_status: 'READY' }).lean();
  const byId = new Map(media.map((m) => [m._id, m]));
  const tracks = [];
  for (const s of subs) {
    const m = byId.get(s.media_asset_id);
    if (!m) continue;
    const storage = await storageProviderById(m.storage_provider_id);
    if (!storage?.is_active) continue;
    let url: string | null;
    if (storage.provider_type === 'LOCAL') {
      const token = signPlayback({ sid: session._id, spid: storage._id, p: m.storage_key, e: Math.floor(session.url_expires_at.getTime() / 1000) });
      url = `${apiBase}/api/v1/playback/${token}/${encodeURIComponent(path.basename(m.storage_key))}`;
    } else url = m.visibility === 'PUBLIC' ? remoteUrl(storage, m.storage_key) : null;
    if (!url) continue;
    tracks.push({ id: s._id, language: s.language_code, label: `${languageLabel(s.language_code)}${s.is_official ? '' : ' (community)'}`, format: 'VTT' as const, url, isDefault: s.is_default, isOfficial: s.is_official });
  }
  return tracks;
}

function sourceSummary(s: SourceOption) {
  return {
    assetId: s.assetId,
    provider: { id: s.provider._id, name: s.provider.name },
    protocol: s.protocol,
    resolution: s.asset.resolution,
    qualities: s.qualities,
    audioLanguages: s.audioLanguages.map((code) => ({ code, label: languageLabel(code) })),
    primaryLanguage: s.asset.language_code,
  };
}

async function playbackInfo(session: IStreamingSession, resolved: ResolvedStream, chosen: SourceOption, ctx: SourcesResult, apiBase: string) {
  const [subtitles, nav, resume] = await Promise.all([subtitleTracks(ctx.episode._id, session, apiBase), navigation(ctx.anime._id, ctx.episode._id), resumePoint(session.user_id, ctx.episode._id)]);
  const e = ctx.episode;
  const marker = (start: number | null, end: number | null) => (start != null && end != null && end > start ? { start, end } : null);
  return {
    session: {
      id: session._id,
      status: session.status,
      expiresAt: session.expires_at,
      urlExpiresAt: session.url_expires_at,
      refreshAfterSeconds: Math.max(30, Math.floor(env.streaming.sessionTtlSeconds / 2)),
    },
    source: { ...sourceSummary(chosen), url: resolved.url, mimeType: resolved.mimeType, expiresAt: resolved.expiresAt },
    alternatives: ctx.sources.filter((s) => s.assetId !== chosen.assetId).map(sourceSummary),
    subtitles,
    skip: { intro: marker(e.intro_start_seconds, e.intro_end_seconds), outro: marker(e.outro_start_seconds, e.outro_end_seconds) },
    episode: { id: e._id, number: e.episode_number, title: e.title, durationSeconds: e.duration_seconds, seasonNumber: ctx.season.season_number },
    anime: { id: ctx.anime._id, title: ctx.anime.title },
    navigation: nav,
    resume,
    access: { type: session.access_type, licenseId: session.license_id, country: session.country_code },
  };
}

export type PlaybackInfo = Awaited<ReturnType<typeof playbackInfo>>;

/** Authorizes and opens a playback session on the best (or chosen) source, falling back on failure. */
export async function createPlaybackSession(input: PlaybackInput): Promise<PlaybackInfo> {
  const ctx = await listSources({ userId: input.userId, episodeId: input.episodeId, country: input.country, signal: input.signal });
  if (!ctx.access.allowed) {
    void recordAudit(null, { action: 'playback.denied', entityType: 'anime_episode', entityId: input.episodeId, actorType: 'USER', actorId: input.userId, newValues: { reason: ctx.access.reason, country: input.country } });
    throw accessError(ctx.access);
  }
  const access = ctx.access;
  let order = ctx.sources.filter((s) => !input.excludeAssetIds?.includes(s.assetId));
  if (input.assetId) {
    const chosen = order.find((s) => s.assetId === input.assetId);
    if (!chosen) {
      const why = ctx.unavailable.find((u) => u.assetId === input.assetId);
      throw new AppError('STREAM_UNAVAILABLE', 'That source is not available right now.', { details: { assetId: input.assetId, reason: why?.reason ?? 'UNKNOWN_SOURCE' } });
    }
    order = [chosen, ...order.filter((s) => s !== chosen)];
  } else if (input.audioLanguage) {
    const lang = input.audioLanguage.toLowerCase();
    order = [...order.filter((s) => s.audioLanguages.includes(lang)), ...order.filter((s) => !s.audioLanguages.includes(lang))];
  }
  if (!order.length) {
    void recordAudit(null, { action: 'playback.denied', entityType: 'anime_episode', entityId: input.episodeId, actorType: 'USER', actorId: input.userId, newValues: { reason: 'NO_SOURCE', country: input.country, unavailable: ctx.unavailable.map((u) => u.reason) } });
    throw noSourceError(ctx);
  }

  const attempts: { assetId: string; provider: string; kind: string }[] = [];
  for (const option of order) {
    const now = new Date();
    const sessionId = randomUUID();
    const urlExpiresAt = urlExpiry(now, option);
    try {
      const resolved = await callProvider(
          option.provider,
          'resolve',
          (actx) => adapterFor(option.provider.adapter).resolve(actx, option.asset, option.media, { sessionId, expiresAt: urlExpiresAt, apiBase: input.apiBase }),
          { signal: input.signal, userId: input.userId, meta: { asset_id: option.assetId, episode_id: input.episodeId } },
      );
      if (resolved.expiresAt.getTime() <= Date.now() + 5000) throw new StreamError('EXPIRED', 'The provider returned an already-expired URL');
      await enforceSessionLimit(input.userId, now);
      const session = await StreamingSession.create({
        _id: sessionId,
        user_id: input.userId,
        episode_id: input.episodeId,
        user_session_id: input.userSessionId,
        streaming_asset_id: option.assetId,
        started_at: now,
        expires_at: minDate(new Date(now.getTime() + env.streaming.sessionTtlSeconds * 1000), urlExpiresAt),
        status: 'ACTIVE',
        provider_id: option.provider._id,
        license_id: option.license?._id ?? null,
        access_type: access.accessType,
        access_rule_id: access.ruleId,
        grant_id: access.grantId,
        subscription_id: access.subscriptionId,
        country_code: input.country,
        ip_address: input.ip,
        user_agent: input.userAgent?.slice(0, 500) ?? null,
        url_expires_at: urlExpiresAt,
      });
      metrics.inc('playback_sessions_created_total', { protocol: option.protocol, provider: option.provider.name });
      if (attempts.length) metrics.inc('playback_fallbacks_total', { provider: option.provider.name });
      void recordAudit(null, {
        action: 'playback.authorized',
        entityType: 'streaming_session',
        entityId: sessionId,
        actorType: 'USER',
        actorId: input.userId,
        newValues: { episode_id: input.episodeId, asset_id: option.assetId, provider_id: option.provider._id, license_id: option.license?._id ?? null, license_reference: option.license?.license_reference ?? null, access_type: access.accessType, country: input.country, fallback_attempts: attempts.length },
      });
      log.info('playback session created', { sessionId, episodeId: input.episodeId, provider: option.provider.name, protocol: option.protocol, attempts: attempts.length });
      return playbackInfo(session.toObject(), resolved, option, ctx, input.apiBase);
    } catch (e) {
      const se = classify(e);
      if (se.kind === 'CANCELLED') throw new AppError('STREAM_UNAVAILABLE', 'Request cancelled.');
      attempts.push({ assetId: option.assetId, provider: option.provider.name, kind: se.kind });
      await markAssetFailure(option.assetId, se);
    }
  }
  metrics.inc('playback_failures_total');
  throw new AppError('STREAM_UNAVAILABLE', 'None of the video sources could be started. Try again shortly.', { details: { attempts } });
}

async function ownedSession(userId: string, sessionId: string) {
  const s = await StreamingSession.findOne({ _id: sessionId, user_id: userId });
  if (!s) throw notFound('Playback session');
  return s;
}

async function revoke(s: InstanceType<typeof StreamingSession>, reason: string) {
  s.status = 'REVOKED';
  s.ended_at = new Date();
  s.end_reason = reason;
  await s.save();
  sessionStatusCache.delete(s._id);
}

/**
 * Keeps a session alive (the player calls this every refreshAfterSeconds).
 * Access, license and territory are checked again; the URL stays the same
 * until its hard expiry nears, then a fresh one is issued.
 */
export async function refreshPlaybackSession(
    input: { userId: string; sessionId: string; country: string | null; apiBase: string; signal?: AbortSignal },
    mode: 'refresh' | 'read' = 'refresh',
): Promise<PlaybackInfo> {
  const s = await ownedSession(input.userId, input.sessionId);
  const now = new Date();
  if (s.status === 'ACTIVE' && s.expires_at <= now) {
    s.status = 'EXPIRED';
    s.ended_at = now;
    s.end_reason = 'TIMED_OUT';
    await s.save();
  }
  if (s.status !== 'ACTIVE') throw new AppError('SESSION_EXPIRED', 'This playback session has ended. Start playback again.', { details: { status: s.status, reason: s.end_reason } });

  const ctx = await listSources({ userId: input.userId, episodeId: s.episode_id, country: input.country, signal: input.signal });
  if (!ctx.access.allowed) {
    await revoke(s, `ACCESS_${ctx.access.reason}`);
    throw accessError(ctx.access);
  }
  const option = ctx.sources.find((o) => o.assetId === s.streaming_asset_id);
  if (!option) {
    const why = ctx.unavailable.find((u) => u.assetId === s.streaming_asset_id)?.reason ?? 'SOURCE_GONE';
    await revoke(s, why);
    const err = noSourceError({ ...ctx, unavailable: ctx.unavailable.filter((u) => u.assetId === s.streaming_asset_id) });
    throw err.code === 'STREAM_UNAVAILABLE' ? new AppError('SESSION_EXPIRED', 'This source stopped working. Start playback again.', { details: { reason: why } }) : err;
  }
  const ttlMs = env.streaming.sessionTtlSeconds * 1000;
  if (mode === 'refresh' && s.url_expires_at.getTime() - now.getTime() < ttlMs) s.url_expires_at = urlExpiry(now, option);
  const resolved = await callProvider(
      option.provider,
      'resolve',
      (actx) => adapterFor(option.provider.adapter).resolve(actx, option.asset, option.media, { sessionId: s._id, expiresAt: s.url_expires_at, apiBase: input.apiBase }),
      { signal: input.signal, userId: input.userId, meta: { asset_id: option.assetId, session_id: s._id } },
  ).catch(async (e) => {
    await revoke(s, `RESOLVE_${classify(e).kind}`);
    throw new AppError('SESSION_EXPIRED', 'This source stopped working. Start playback again.', { details: { reason: classify(e).kind } });
  });
  if (mode === 'refresh') {
    s.expires_at = minDate(new Date(now.getTime() + ttlMs), s.url_expires_at);
    s.country_code = input.country;
    s.refresh_count += 1;
    await s.save();
    sessionStatusCache.delete(s._id);
  }
  return playbackInfo(s.toObject(), resolved, option, ctx, input.apiBase);
}

/** Current playback info (same URL) for an active session, re-checking access but not extending it. */
export async function getPlaybackSession(input: { userId: string; sessionId: string; country: string | null; apiBase: string }) {
  return refreshPlaybackSession(input, 'read');
}

export async function endPlaybackSession(userId: string, sessionId: string, reason = 'USER_ENDED') {
  const s = await ownedSession(userId, sessionId);
  if (s.status === 'ACTIVE') {
    s.status = 'ENDED';
    s.ended_at = new Date();
    s.end_reason = reason.slice(0, 100);
    await s.save();
  }
  sessionStatusCache.delete(s._id);
  return { id: s._id, status: s.status, endedAt: s.ended_at };
}

/** The player hit an unrecoverable error on this source: try the next one. */
export async function fallbackPlayback(input: PlaybackInput & { sessionId: string; reason: string }) {
  const s = await ownedSession(input.userId, input.sessionId);
  const failed = s.streaming_asset_id;
  await markAssetFailure(failed, new StreamError('UNAVAILABLE', `Player reported: ${input.reason}`.slice(0, 300)));
  void recordError({ code: 'PLAYER_ERROR', service: 'streaming', message: input.reason.slice(0, 500), userId: input.userId, metadata: { provider_id: s.provider_id, asset_id: failed, session_id: s._id } });
  if (s.status === 'ACTIVE') await endPlaybackSession(input.userId, s._id, 'FALLBACK');
  return createPlaybackSession({ ...input, episodeId: s.episode_id, assetId: undefined, excludeAssetIds: [...(input.excludeAssetIds ?? []), failed] });
}

// ── Playback file authorization (per segment request) ───────────────────

const sessionStatusCache = new TtlCache<{ active: boolean; expiresAt: number }>(20_000);

/** Is this streaming session still allowed to fetch files? Cached ≤5 s. */
export async function sessionAllowsPlayback(sessionId: string): Promise<boolean> {
  const now = Date.now();
  let hit = sessionStatusCache.get(sessionId);
  if (!hit) {
    const s = await StreamingSession.findById(sessionId, { status: 1, expires_at: 1, url_expires_at: 1 }).lean();
    hit = { active: !!s && s.status === 'ACTIVE', expiresAt: s ? Math.min(s.expires_at.getTime(), s.url_expires_at.getTime()) : 0 };
    sessionStatusCache.set(sessionId, hit, Math.max(0, Math.min(5000, hit.expiresAt - now)));
  }
  return hit.active && hit.expiresAt > now;
}

// ── Provider administration helpers ─────────────────────────────────────

export async function checkProviderHealth(providerId: string) {
  const p = await ContentProvider.findById(providerId).lean();
  if (!p) throw notFound('Content provider');
  const adapter = adapterFor(p.adapter);
  let result: { ok: boolean; latencyMs: number; message: string };
  try {
    result = await callProvider(
        p,
        'health',
        async (ctx) => {
          const r = await adapter.health(ctx);
          if (!r.ok) throw new StreamError('UNAVAILABLE', r.message);
          return r;
        },
        { retries: 0 },
    );
  } catch (e) {
    result = { ok: false, latencyMs: 0, message: classify(e).message };
  }
  const status = !result.ok ? 'DOWN' : result.latencyMs > p.timeout_ms / 2 ? 'DEGRADED' : 'HEALTHY';
  await ContentProvider.updateOne({ _id: p._id }, { health: { status, checked_at: new Date(), latency_ms: result.latencyMs || null, message: result.message.slice(0, 500) } });
  return { providerId: p._id, status, ...result, runtime: providerRuntime(p) };
}

export function streamingMetrics() {
  return metrics.snapshot();
}

export function clearStreamingCaches() {
  clearVideoAvailability();
  probeCache.clear();
  metaCache.clear();
  sessionStatusCache.clear();
}

/** Re-probes one asset now (admin "verify"). */
export async function verifyAsset(assetId: string) {
  const a = await StreamingAsset.findById(assetId).lean();
  if (!a) throw notFound('Streaming asset');
  const p = await ContentProvider.findById(a.provider_id).lean();
  if (!p) throw notFound('Content provider');
  const media = a.media_asset_id ? await MediaAsset.findById(a.media_asset_id).lean() : null;
  probeCache.delete(a._id);
  try {
    const probe = await probeAsset(p, a, media);
    return { ok: true as const, assetId: a._id, probe };
  } catch (e) {
    const se = classify(e);
    return { ok: false as const, assetId: a._id, kind: se.kind, message: se.message };
  }
}