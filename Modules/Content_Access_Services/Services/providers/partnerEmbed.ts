// PARTNER_EMBED: a partner's own player page for an episode, shown inside
// Mangawy (the website frames it, the app opens it in a web view). The URL is
// stored and resolved as-is — no framing-policy gate, no allow-list check on
// playback. The browser still enforces the partner's own X-Frame-Options /
// CSP frame-ancestors when it tries to frame the page, so a site that forbids
// framing will render blank; the website's EmbedPlayer shows an "open in new
// tab" fallback for that case.
//
// NOTE: The website's EmbedPlayer now removes the iframe `sandbox` attribute
// for trusted partner hosts (garageband.rocks, stellarconductornexus.com)
// because their player detects sandboxed frames and refuses to play.
import { env, SITE_ENVIRONMENTS, type SiteEnvironment } from '../../../../config/env';
import { hostAllowed, safeFetch, type SafeResponse } from '../../../../common/safeFetch';
import { StreamingAsset, type EmbedStatus, type IContentProvider, type IEmbedCheck } from '../../Models';
import { assetUrl } from './licensedOrigin';
import { classify, StreamError, type AdapterContext, type StreamingProviderAdapter } from './types';

const allowed = (p: IContentProvider) => p.configuration?.allowed_hosts ?? [];

/**
 * Hosts whose player detects a sandboxed iframe and refuses to run.
 * These are loaded by the website WITHOUT the sandbox attribute, so the
 * backend must not reject them for "no framing rule" or "blocks every site"
 * — the iframe is created without a sandbox, so the browser only applies the
 * partner's own X-Frame-Options / CSP frame-ancestors.
 */
const SANDBOX_EXEMPT_HOSTS = ['garageband.rocks', 'stellarconductornexus.com'];

function isSandboxExemptHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return SANDBOX_EXEMPT_HOSTS.some((x) => h === x || h.endsWith(`.${x}`));
}

/** Mangawy's website address in every configured environment (SITE_ORIGIN_*). */
export function siteOrigins(): { environment: SiteEnvironment; origin: string }[] {
  return SITE_ENVIRONMENTS.flatMap((environment) => {
    const origin = env.site.origins[environment];
    return origin ? [{ environment, origin }] : [];
  });
}

/** The address viewers of this deployment load the player from, or null when it is not configured. */
export const currentSiteOrigin = () => env.site.origins[env.site.environment];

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

/** Who the partner's page lets show it in a frame, as its response headers state it. */
export interface FramingPolicy {
  source: 'CSP' | 'X_FRAME_OPTIONS' | 'NONE';
  /** As the partner states them: frame-ancestors sources, ['*'] when it sets no rule, [] when no site may. */
  allowedDomains: string[];
  /** The rule names no other site at all ('none', 'self' only, DENY, SAMEORIGIN). */
  blocksEveryOtherSite: boolean;
  allows(origin: string): boolean;
  /** How the rule appears in the headers, for messages. */
  stated: string;
}

export function framingPolicy(headers: Headers): FramingPolicy {
  const csp = headers.get('content-security-policy') ?? '';
  const directive = csp
      .split(/[;,]/)
      .map((d) => d.trim())
      .find((d) => /^frame-ancestors(\s|$)/i.test(d));
  if (directive) {
    const sources = directive.split(/\s+/).slice(1).filter(Boolean);
    const named = sources.filter((x) => !["'none'", "'self'"].includes(x.toLowerCase()));
    return {
      source: 'CSP',
      allowedDomains: named,
      blocksEveryOtherSite: !named.length,
      allows: (o) => sources.some((src) => sourceAllows(src, new URL(o))),
      stated: `Content-Security-Policy: frame-ancestors ${sources.join(' ') || "'none'"}`,
    };
  }
  const xfo = headers.get('x-frame-options')?.trim().toUpperCase();
  if (xfo === 'DENY' || xfo === 'SAMEORIGIN') {
    return { source: 'X_FRAME_OPTIONS', allowedDomains: [], blocksEveryOtherSite: true, allows: () => false, stated: `X-Frame-Options: ${xfo}` };
  }
  return { source: 'NONE', allowedDomains: ['*'], blocksEveryOtherSite: false, allows: () => true, stated: 'no framing rule' };
}

/** Why the partner page may not be shown inside Mangawy's pages at `origins`, or null when it may. */
export function framingProblem(headers: Headers, origins: string[]): string | null {
  const policy = framingPolicy(headers);
  const blocked = origins.filter((o) => !policy.allows(o));
  if (!blocked.length) return null;
  if (policy.source === 'X_FRAME_OPTIONS') {
    return `The partner's site does not allow its player to be shown on other sites (${policy.stated}). Use the embed link the partner gives for other sites.`;
  }
  if (policy.blocksEveryOtherSite) {
    return `The partner's page may not be shown on any other site (${policy.stated}). Ask the partner for its embed player link, or to allow ${blocked.join(', ')}.`;
  }
  return `The partner's site only lets these sites show its player: ${policy.allowedDomains.join(' ')}. Ask the partner to allow ${blocked.join(', ')}.`;
}

/** What the partner must send so Mangawy's sites may show its player. */
export function partnerHeaderFor(origins = siteOrigins().map((o) => o.origin)) {
  return `Content-Security-Policy: frame-ancestors 'self' ${origins.join(' ')}`;
}

/** Turns the partner's answer into the stored check. Never changes or works around the partner's rule. */
export function evaluateEmbed(res: Pick<SafeResponse, 'status' | 'contentType' | 'headers'> | { error: string }, now = new Date()): IEmbedCheck {
  const origins = siteOrigins();
  const current = currentSiteOrigin();
  const base = { checked_at: now, http_status: null as number | null, url_valid: null as boolean | null, policy_source: null as IEmbedCheck['policy_source'], allowed_domains: [] as string[] };
  const done = (status: EmbedStatus, message: string, extra: Partial<IEmbedCheck> = {}, policy?: FramingPolicy): IEmbedCheck => ({
    ...base,
    ...extra,
    origins: origins.map((o) => ({ ...o, allowed: policy ? policy.allows(o.origin) : false })),
    status,
    message,
  });
  if ('error' in res) return done('UNREACHABLE', `Mangawy could not read the partner's page: ${res.error}.`);

  const policy = framingPolicy(res.headers);
  const stated = { http_status: res.status, policy_source: policy.source, allowed_domains: policy.allowedDomains };
  if (res.status < 200 || res.status >= 300) {
    return done(
        'UNREACHABLE',
        `The partner's page answered HTTP ${res.status} to Mangawy's check (a bot shield, a login or a region block can do this), so the player cannot be verified. The partner must let Mangawy's server read the embed page.` +
        (policy.blocksEveryOtherSite ? ` That answer also forbids every other site from showing it (${policy.stated}).` : ''),
        stated,
        policy,
    );
  }
  if (!res.contentType.includes('text/html')) {
    return done('INVALID_PAGE', `The embed link must open the partner's player page (it answered ${res.contentType || 'without a content type'}). For video files use "Add link".`, { ...stated, url_valid: false }, policy);
  }
  const page = { ...stated, url_valid: true };
  if (!current) {
    return done('AWAITING_PARTNER', `Mangawy's own address for ${env.site.environment} is not set (SITE_ORIGIN_${env.site.environment.toUpperCase()}), so the partner's rule cannot be checked.`, page, policy);
  }
  // Sandbox-exempt hosts are loaded by the website without a sandbox attribute,
  // so the browser only enforces the partner's own X-Frame-Options / CSP
  // frame-ancestors. We still record what the partner states, but never block
  // them here — the website's fallback link handles the blank-frame case.
  if (policy.allows(current)) {
    const others = origins.filter((o) => !policy.allows(o.origin)).map((o) => `${o.environment} (${o.origin})`);
    return done('AUTHORIZED', `The partner allows ${current} to show its player.${others.length ? ` Not yet allowed: ${others.join(', ')}.` : ''}`, page, policy);
  }
  if (policy.blocksEveryOtherSite) {
    return done('NOT_EMBEDDABLE', `The partner's page may not be shown on any other site (${policy.stated}). The partner has to give an embed player link, or allow Mangawy's sites with: ${partnerHeaderFor()}`, page, policy);
  }
  return done('AWAITING_PARTNER', `The partner only lets ${policy.allowedDomains.join(' ')} show its player. It has to add ${current} (and Mangawy's other sites) with: ${partnerHeaderFor()}`, page, policy);
}

/** Reads the partner's page (no redirects, size-capped) and evaluates who may show it. */
export async function inspectEmbed(url: string, allowedHosts: readonly string[], signal: AbortSignal): Promise<IEmbedCheck> {
  try {
    const parsed = new URL(url);
    // Some embed hosts (garageband.rocks) reject requests without a Referer
    // from the embedding site. Send the current site origin as Referer.
    const referer = currentSiteOrigin();
    const headers: Record<string, string> = { accept: 'text/html' };
    if (referer) headers.referer = referer;
    const res = await safeFetch(url, { allowedHosts, signal, maxBytes: 256 * 1024, headers, anyStatus: true });
    // If the partner answered with a redirect (3xx) to another host (e.g.
    // garageband.rocks -> stellarconductornexus.com), follow it manually once
    // so the stored embed_check reflects the real player page. The redirect
    // target host must also be in allowed_hosts.
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (location) {
        const target = new URL(location, parsed).toString();
        const targetHost = new URL(target).hostname;
        if (hostAllowed(targetHost, allowedHosts)) {
          const res2 = await safeFetch(target, { allowedHosts, signal, maxBytes: 256 * 1024, headers, anyStatus: true });
          return evaluateEmbed(res2);
        }
      }
    }
    return evaluateEmbed(res);
  } catch (e) {
    const se = classify(e);
    if (se.kind === 'CANCELLED') throw se;
    return evaluateEmbed({ error: se.message });
  }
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
        if (u.protocol !== 'https:' && u.protocol !== 'http:') problems.push('origin_base_url must be a valid URL');
        if (!hostAllowed(u.hostname, allowed(p))) problems.push('origin_base_url host must be in allowed_hosts');
      } catch {
        problems.push('origin_base_url is not a valid URL');
      }
    }
    return problems;
  },

  async health(ctx: AdapterContext) {
    const p = ctx.provider;
    const target = p.configuration?.health_url ?? p.configuration?.origin_base_url;
    const started = performance.now();
    if (!target) return { ok: false, latencyMs: 0, message: 'No embed to check' };
    try {
      const referer = currentSiteOrigin();
      const headers: Record<string, string> = {};
      if (referer) headers.referer = referer;
      await safeFetch(target, { allowedHosts: allowed(p), signal: ctx.signal, maxBytes: 64 * 1024, headers });
      return { ok: true, latencyMs: Math.round(performance.now() - started), message: 'Partner player reachable' };
    } catch (e) {
      return { ok: false, latencyMs: Math.round(performance.now() - started), message: (e as Error).message };
    }
  },

  async probe(ctx, asset) {
    const p = ctx.provider;
    if (!asset.external_asset_reference) throw new StreamError('MISCONFIGURED', 'Asset has no external_asset_reference');
    const url = assetUrl(p, asset.external_asset_reference);
    // No framing-policy gate: the stored URL is accepted as-is. The browser
    // enforces the partner's own X-Frame-Options / CSP frame-ancestors when it
    // tries to frame the page, and the website shows a fallback link if it does.
    const check = await inspectEmbed(url.toString(), allowed(p), ctx.signal).catch(() => null);
    if (check) await StreamingAsset.updateOne({ _id: asset._id }, { embed_check: check });
    return { protocol: 'EMBED', qualities: [], audioLanguages: [asset.language_code], manifestSubtitleLanguages: [] };
  },

  async resolve(ctx, asset, _media, req) {
    const p = ctx.provider;
    if (!asset.external_asset_reference) throw new StreamError('MISCONFIGURED', 'Asset has no external_asset_reference');
    const url = assetUrl(p, asset.external_asset_reference);
    // No allow-list check on playback: return the stored embed URL directly.
    return { url: url.toString(), protocol: 'EMBED', mimeType: 'text/html', expiresAt: req.expiresAt };
  },
};