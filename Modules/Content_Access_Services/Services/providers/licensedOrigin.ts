// LICENSED_ORIGIN: a rights holder streams from its own HTTPS origin/CDN.
// The asset's external_asset_reference is a path under the provider's
// origin_base_url; every URL must stay on the provider's allowed hosts.
// Optional HMAC URL signing uses a secret read from the environment.
import { createHmac } from 'node:crypto';
import { env } from '../../../../config/env';
import { assertSafeUrl, hostAllowed, safeFetch } from '../../../../common/safeFetch';
import { MIME_TYPES, inspectSource } from '../../../Media_Services/Services/manifests';
import type { IContentProvider, IStreamingAsset } from '../../Models';
import { StreamError, type AdapterContext, type StreamingProviderAdapter } from './types';

function baseUrl(p: IContentProvider): URL {
  const raw = p.configuration?.origin_base_url;
  if (!raw) throw new StreamError('MISCONFIGURED', 'origin_base_url is not set');
  const u = new URL(raw.endsWith('/') ? raw : `${raw}/`);
  return u;
}

function secretOf(p: IContentProvider): string | null {
  if ((p.configuration?.url_signing ?? 'NONE') === 'NONE') return null;
  const name = p.configuration?.secret_env;
  const secret = name ? process.env[name] : undefined;
  if (!secret) throw new StreamError('MISCONFIGURED', `Signing secret env var ${name ?? '(unset)'} is empty`);
  return secret;
}

/** The asset URL, refusing absolute or protocol-relative references that leave the origin. */
export function assetUrl(p: IContentProvider, reference: string): URL {
  if (/^[a-z][a-z0-9+.-]*:/i.test(reference) || reference.startsWith('//') || reference.includes('\\')) {
    throw new StreamError('UNSAFE_URL', 'external_asset_reference must be a path relative to the origin');
  }
  const base = baseUrl(p);
  const url = new URL(reference.replace(/^\/+/, ''), base);
  if (url.host !== base.host || !url.pathname.startsWith(base.pathname)) throw new StreamError('UNSAFE_URL', 'Reference escapes the origin');
  return url;
}

/** expires + token = HMAC-SHA256(secret, "<path>:<expires>"), hex. */
export function signUrl(url: URL, secret: string | null, expiresAt: Date): string {
  if (!secret) return url.toString();
  const expires = Math.floor(expiresAt.getTime() / 1000);
  const token = createHmac('sha256', secret).update(`${url.pathname}:${expires}`).digest('hex');
  const signed = new URL(url);
  signed.searchParams.set('expires', String(expires));
  signed.searchParams.set('token', token);
  return signed.toString();
}

const allowed = (p: IContentProvider) => p.configuration?.allowed_hosts ?? [];

export const licensedOriginAdapter: StreamingProviderAdapter = {
  key: 'LICENSED_ORIGIN',

  capabilities(p) {
    return {
      search: false,
      details: false,
      seasons: false,
      episodes: false,
      sources: true,
      resolve: true,
      // Subtitles come from Mangawy's subtitle table or the manifest; qualities from the manifest.
      subtitles: true,
      qualities: true,
      skipTimes: true,
      health: !!p.configuration?.health_url || !!p.configuration?.origin_base_url,
      languages: p.configuration?.languages ?? [],
      protocols: p.configuration?.protocols?.length ? p.configuration.protocols : ['HLS', 'DASH'],
    };
  },

  validateConfig(p) {
    const problems: string[] = [];
    const raw = p.configuration?.origin_base_url;
    if (!raw) problems.push('origin_base_url is required');
    else {
      try {
        const u = new URL(raw);
        if (u.protocol !== 'https:' && !(env.streaming.allowPrivateOrigins && u.protocol === 'http:')) problems.push('origin_base_url must be HTTPS');
        if (!hostAllowed(u.hostname, allowed(p))) problems.push('origin_base_url host must be in allowed_hosts');
      } catch {
        problems.push('origin_base_url is not a valid URL');
      }
    }
    if (!allowed(p).length) problems.push('allowed_hosts must list the provider hosts');
    if (p.configuration?.health_url) {
      try {
        if (!hostAllowed(new URL(p.configuration.health_url).hostname, allowed(p))) problems.push('health_url host must be in allowed_hosts');
      } catch {
        problems.push('health_url is not a valid URL');
      }
    }
    if ((p.configuration?.url_signing ?? 'NONE') === 'HMAC_QUERY') {
      const name = p.configuration?.secret_env;
      if (!name || !/^[A-Z][A-Z0-9_]{2,63}$/.test(name)) problems.push('secret_env must name an environment variable (A-Z, 0-9, _)');
      else if (!process.env[name]) problems.push(`environment variable ${name} is not set on the server`);
    }
    return problems;
  },

  async health(ctx: AdapterContext) {
    const p = ctx.provider;
    const target = p.configuration?.health_url ?? baseUrl(p).toString();
    const started = performance.now();
    try {
      await safeFetch(target, { allowedHosts: allowed(p), signal: ctx.signal, method: p.configuration?.health_url ? 'GET' : 'HEAD', maxBytes: 64 * 1024 });
      return { ok: true, latencyMs: Math.round(performance.now() - started), message: 'Origin reachable' };
    } catch (e) {
      return { ok: false, latencyMs: Math.round(performance.now() - started), message: (e as Error).message };
    }
  },

  async probe(ctx, asset: IStreamingAsset) {
    const p = ctx.provider;
    if (!asset.external_asset_reference) throw new StreamError('MISCONFIGURED', 'Asset has no external_asset_reference');
    const url = signUrl(assetUrl(p, asset.external_asset_reference), secretOf(p), new Date(ctx.now.getTime() + 60_000));
    const res = await safeFetch(url, {
      allowedHosts: allowed(p),
      signal: ctx.signal,
      maxBytes: asset.protocol === 'MP4' ? 1024 : 2 * 1024 * 1024,
      headers: asset.protocol === 'MP4' ? { range: 'bytes=0-1023' } : {},
    });
    const info = inspectSource(asset.protocol, res.body, res.contentType);
    return {
      protocol: asset.protocol,
      qualities: info.qualities.length ? info.qualities : asset.qualities,
      audioLanguages: info.audioLanguages.length ? info.audioLanguages : [asset.language_code],
      manifestSubtitleLanguages: info.subtitleLanguages,
    };
  },

  async resolve(ctx, asset, _media, req) {
    const p = ctx.provider;
    if (!asset.external_asset_reference) throw new StreamError('MISCONFIGURED', 'Asset has no external_asset_reference');
    const url = signUrl(assetUrl(p, asset.external_asset_reference), secretOf(p), req.expiresAt);
    await assertSafeUrl(url, allowed(p));
    return { url, protocol: asset.protocol, mimeType: MIME_TYPES[asset.protocol], expiresAt: req.expiresAt };
  },
};
