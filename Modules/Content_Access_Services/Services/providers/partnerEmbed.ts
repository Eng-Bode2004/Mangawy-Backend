// PARTNER_EMBED: a licensed partner lets Mangawy show its own web player
// (an "official embed", like a YouTube embed) for an episode. Mangawy never
// touches the video itself: the website frames the partner's player and the
// app opens it in a web view, so the partner keeps its player, ads and
// protection.
//
// An embed is only accepted when the partner's site itself allows other sites
// to show it (X-Frame-Options / CSP frame-ancestors): ordinary watch pages
// forbid that, so they are refused with a clear message.
import { env } from '../../../../config/env';
import { assertSafeUrl, hostAllowed, safeFetch } from '../../../../common/safeFetch';
import type { IContentProvider } from '../../Models';
import { assetUrl } from './licensedOrigin';
import { StreamError, type AdapterContext, type StreamingProviderAdapter } from './types';

const allowed = (p: IContentProvider) => p.configuration?.allowed_hosts ?? [];

/** Origins the embed is shown on: the website (APP_URL). */
export const embeddingOrigins = () => [new URL(env.appUrl).origin];

/** Does one frame-ancestors source expression allow `origin`? */
function sourceAllows(source: string, origin: URL): boolean {
  const s = source.trim().toLowerCase();
  if (s === '*') return true;
  if (s === "'none'" || s === "'self'") return false;
  if (/^[a-z][a-z0-9+.-]*:$/.test(s)) return origin.protocol === s;
  const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*\.)?([^/:]+)(?::(\d+|\*))?/.exec(s);
  if (!m) return false;
  const [, scheme, wildcard, host, port] = m;
  if (scheme && `${scheme}:` !== origin.protocol) return false;
  if (!scheme && origin.protocol !== 'https:' && origin.protocol !== 'http:') return false;
  const h = origin.hostname.toLowerCase();
  if (wildcard ? !h.endsWith(`.${host}`) : h !== host) return false;
  if (port && port !== '*') return (origin.port || (origin.protocol === 'https:' ? '443' : '80')) === port;
  if (!port && origin.port) return false;
  return true;
}

/** Why the partner page may not be shown inside Mangawy's pages, or null when it may. */
export function framingProblem(headers: Headers, origins: string[]): string | null {
  const csp = headers.get('content-security-policy') ?? '';
  const directive = csp
    .split(/[;,]/)
    .map((d) => d.trim())
    .find((d) => /^frame-ancestors(\s|$)/i.test(d));
  if (directive) {
    // CSP frame-ancestors overrides X-Frame-Options in every current browser.
    const sources = directive.split(/\s+/).slice(1);
    const blocked = origins.filter((o) => !sources.some((src) => sourceAllows(src, new URL(o))));
    return blocked.length ? `The partner's site only lets these sites show its player: ${sources.join(' ') || "'none'"}. Ask the partner to allow ${blocked.join(', ')}.` : null;
  }
  const xfo = headers.get('x-frame-options')?.trim().toUpperCase();
  if (xfo === 'DENY' || xfo === 'SAMEORIGIN') {
    return "The partner's site does not allow its player to be shown on other sites (X-Frame-Options). Use the embed link the partner gives for other sites.";
  }
  return null;
}

export const partnerEmbedAdapter: StreamingProviderAdapter = {
  key: 'PARTNER_EMBED',

  capabilities(p) {
    return {
      search: false,
      details: false,
      seasons: false,
      episodes: false,
      sources: true,
      resolve: true,
      // The partner's player handles subtitles, qualities and skipping.
      subtitles: false,
      qualities: false,
      skipTimes: false,
      health: !!p.configuration?.health_url || !!p.configuration?.origin_base_url,
      languages: p.configuration?.languages ?? [],
      protocols: ['EMBED'],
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
    if (!allowed(p).length) problems.push('allowed_hosts must list the partner hosts');
    return problems;
  },

  async health(ctx: AdapterContext) {
    const p = ctx.provider;
    const target = p.configuration?.health_url ?? p.configuration?.origin_base_url;
    const started = performance.now();
    if (!target) return { ok: false, latencyMs: 0, message: 'No embed to check' };
    try {
      await safeFetch(target, { allowedHosts: allowed(p), signal: ctx.signal, maxBytes: 64 * 1024 });
      return { ok: true, latencyMs: Math.round(performance.now() - started), message: 'Partner player reachable' };
    } catch (e) {
      return { ok: false, latencyMs: Math.round(performance.now() - started), message: (e as Error).message };
    }
  },

  async probe(ctx, asset) {
    const p = ctx.provider;
    if (!asset.external_asset_reference) throw new StreamError('MISCONFIGURED', 'Asset has no external_asset_reference');
    const url = assetUrl(p, asset.external_asset_reference);
    const res = await safeFetch(url.toString(), { allowedHosts: allowed(p), signal: ctx.signal, maxBytes: 256 * 1024, headers: { accept: 'text/html' } });
    if (!res.contentType.includes('text/html')) {
      throw new StreamError('INVALID_ASSET', `The embed link must open the partner's player page (it answered ${res.contentType || 'without a content type'}). For video files use "Add link".`);
    }
    const problem = framingProblem(res.headers, embeddingOrigins());
    if (problem) throw new StreamError('INVALID_ASSET', problem);
    return { protocol: 'EMBED', qualities: [], audioLanguages: [asset.language_code], manifestSubtitleLanguages: [] };
  },

  async resolve(ctx, asset, _media, req) {
    const p = ctx.provider;
    if (!asset.external_asset_reference) throw new StreamError('MISCONFIGURED', 'Asset has no external_asset_reference');
    const url = assetUrl(p, asset.external_asset_reference);
    await assertSafeUrl(url.toString(), allowed(p));
    return { url: url.toString(), protocol: 'EMBED', mimeType: 'text/html', expiresAt: req.expiresAt };
  },
};
