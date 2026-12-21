// Kawaii Embed Proxy — fetches partner embed pages server-side, strips
// X-Frame-Options / CSP frame-ancestors, and rewrites URLs so the page
// loads correctly inside a Mangawy iframe.
//
// Only hosts listed in KAWAII_PROXY_HOSTS are proxied. Other hosts are
// rejected (403) so this route cannot be abused as an open proxy.
//
// Next.js support: rewrites /_next/ asset paths and injects a small
// script that patches fetch/XHR so dynamic data requests also go through
// the proxy.

import { logger } from '../../../infrastructure/observability';

const log = logger('kawaii-proxy');

const DEFAULT_HOSTS = ['kawaiianime.cc', '*.kawaiianime.cc'];
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
// المسار الكامل للـ route: streamRouter() مركّب على /api/v1/stream،
// والـ route هو /proxy/embed، فالمسار الكامل /api/v1/stream/proxy/embed.
// السكريبت المحقون وكل الروابط المعاد كتابتها لازم تشاور على المسار ده.
const DEFAULT_PATH = '/api/v1/stream/proxy/embed';

export interface KawaiiProxyConfig {
    enabled: boolean;
    hosts: string[];
    path: string;
    maxBytes: number;
    timeoutMs: number;
}

function parseHosts(raw: string | undefined): string[] {
    if (!raw) return DEFAULT_HOSTS;
    return raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export function kawaiiProxyConfig(): KawaiiProxyConfig {
    return {
        enabled: (process.env.KAWAI_PROXY_ENABLED ?? 'true').toLowerCase() !== 'false',
        hosts: parseHosts(process.env.KAWAI_PROXY_HOSTS),
        path: process.env.KAWAI_PROXY_PATH ?? DEFAULT_PATH,
        maxBytes: Number(process.env.KAWAI_PROXY_MAX_BYTES ?? DEFAULT_MAX_BYTES),
        timeoutMs: Number(process.env.KAWAI_PROXY_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS),
    };
}

/** Does `hostname` match any entry in `hosts`? Supports `*.example.com`. */
export function hostInList(hostname: string, hosts: readonly string[]): boolean {
    const h = hostname.toLowerCase();
    return hosts.some((pattern) => {
        const p = pattern.toLowerCase();
        if (p.startsWith('*.')) return h === p.slice(2) || h.endsWith(`.${p.slice(2)}`);
        return h === p;
    });
}

export function isKawaiiProxyHost(hostname: string): boolean {
    return hostInList(hostname, kawaiiProxyConfig().hosts);
}

/** Returns true if the URL should go through the Kawaii proxy. */
export function shouldProxyUrl(rawUrl: string): boolean {
    try {
        const u = new URL(rawUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        return isKawaiiProxyHost(u.hostname);
    } catch {
        return false;
    }
}

export class ProxyError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = 'ProxyError';
    }
}

/** Validates the target URL for proxying. Throws ProxyError on rejection. */
export function validateProxyTarget(rawUrl: string): URL {
    let u: URL;
    try {
        u = new URL(rawUrl);
    } catch {
        throw new ProxyError(400, 'INVALID_URL', 'url is not a valid URL');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new ProxyError(400, 'INVALID_PROTOCOL', 'Only http/https URLs are allowed');
    }
    const cfg = kawaiiProxyConfig();
    if (!cfg.enabled) throw new ProxyError(503, 'PROXY_DISABLED', 'Kawaii proxy is disabled');
    if (!isKawaiiProxyHost(u.hostname)) {
        throw new ProxyError(403, 'HOST_NOT_ALLOWED', `Host ${u.hostname} is not in the Kawaii proxy allow-list`);
    }
    return u;
}

/** Strips headers that prevent framing and forwards only safe ones. */
export function sanitizeResponseHeaders(upstream: Headers): Record<string, string> {
    const out: Record<string, string> = {};
    const keep = [
        'content-type',
        'content-encoding',
        'content-language',
        'cache-control',
        'last-modified',
        'etag',
        'accept-ranges',
        'content-range',
        'content-length',
    ];
    for (const h of keep) {
        const v = upstream.get(h);
        if (v) out[h] = v;
    }
    // Explicitly NEVER forward: x-frame-options, content-security-policy,
    // set-cookie, strict-transport-security, etc.
    return out;
}

/** Builds the injected script that patches fetch/XHR to route through the proxy. */
function buildInjectedScript(proxyPath: string, partnerHost: string): string {
    return `<script>(function(){
  var PROXY=${JSON.stringify(proxyPath)}+'?url=';
  var PARTNER_HOST=${JSON.stringify(partnerHost)};
  function isPartner(u){
    try{return new URL(u,location.origin).hostname===PARTNER_HOST;}catch(e){return false;}
  }
  function rewrite(u){
    if(typeof u!=='string')return u;
    if(u.indexOf(PROXY)===0)return u;
    if(u.indexOf('data:')===0||u.indexOf('blob:')===0||u.indexOf('javascript:')===0)return u;
    try{
      var abs=new URL(u,location.href);
      if(abs.hostname===PARTNER_HOST)return PROXY+encodeURIComponent(abs.toString());
    }catch(e){}
    return u;
  }
  var origFetch=window.fetch;
  window.fetch=function(input,init){
    if(typeof input==='string'){input=rewrite(input);}
    else if(input instanceof Request){
      var r=rewrite(input.url);
      if(r!==input.url)input=new Request(r,input);
    }
    return origFetch.call(this,input,init);
  };
  var OrigXHR=window.XMLHttpRequest;
  window.XMLHttpRequest=function(){
    var xhr=new OrigXHR();
    var origOpen=xhr.open;
    xhr.open=function(method,url){
      var args=Array.prototype.slice.call(arguments);
      args[1]=rewrite(url);
      return origOpen.apply(this,args);
    };
    return xhr;
  };
  // Patch WebSocket to log (WS cannot be proxied through HTTP easily)
  var OrigWS=window.WebSocket;
  if(OrigWS){
    window.WebSocket=function(url,protocols){
      try{
        var u=new URL(url);
        if(u.hostname===PARTNER_HOST){
          console.warn('[kawaii-proxy] WebSocket to partner host cannot be proxied:',url);
        }
      }catch(e){}
      return new OrigWS(url,protocols);
    };
    window.WebSocket.prototype=OrigWS.prototype;
  }
})();</script>`;
}

/** Rewrites URLs inside HTML so they go through the proxy. */
export function rewriteHtml(html: string, baseUrl: URL, proxyPath: string): string {
    const proxyFor = (raw: string): string => {
        if (!raw) return raw;
        const t = raw.trim();
        if (t.startsWith('#') || t.startsWith('data:') || t.startsWith('blob:') || t.startsWith('javascript:') || t.startsWith('mailto:')) return raw;
        let abs: URL;
        try {
            abs = new URL(t, baseUrl);
        } catch {
            return raw;
        }
        if (abs.hostname === baseUrl.hostname || shouldProxyUrl(abs.toString())) {
            return `${proxyPath}?url=${encodeURIComponent(abs.toString())}`;
        }
        return raw;
    };

    // 1. Rewrite attributes: src, href, action, poster, data-src, data-file
    let out = html.replace(
        /\b(src|href|action|poster|data-src|data-file)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi,
        (_m, attr: string, _q: string, dq?: string, sq?: string, bare?: string) => {
            const val = dq ?? sq ?? bare ?? '';
            const rewritten = proxyFor(val);
            return `${attr}="${rewritten.replace(/"/g, '&quot;')}"`;
        },
    );

    // 2. Rewrite Next.js data and RSC paths even when quoted in JS strings
    out = out.replace(/(["'])(\/_next\/[^"']+)\1/g, (_m, q: string, path: string) => {
        const abs = new URL(path, baseUrl).toString();
        return `${q}${proxyPath}?url=${encodeURIComponent(abs)}${q}`;
    });

    // 3. Rewrite <link href> (preload, stylesheet, etc.)
    out = out.replace(/(<link\b[^>]*\bhref\s*=\s*)(["'])([^"']+)\2/gi, (m, pre: string, q: string, href: string) => {
        if (href.startsWith('/_next/') || href.startsWith(baseUrl.origin) || href.startsWith('/')) {
            const abs = new URL(href, baseUrl).toString();
            return `${pre}${q}${proxyPath}?url=${encodeURIComponent(abs)}${q}`;
        }
        return m;
    });

    // 4. Rewrite CSS url(...) — both inside <style> and inline style attributes
    out = out.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (_m, _q: string, url: string) => {
        const rewritten = proxyFor(url.trim());
        return `url("${rewritten.replace(/"/g, '\\"')}")`;
    });

    // 5. Rewrite srcset
    out = out.replace(/\bsrcset\s*=\s*"([^"]*)"/gi, (_m, value: string) => {
        const rewritten = value
            .split(',')
            .map((part) => {
                const tokens = part.trim().split(/\s+/).filter(Boolean);
                if (!tokens.length) return '';
                const [first, ...rest] = tokens;
                return [proxyFor(first!), ...rest].join(' ');
            })
            .filter(Boolean)
            .join(', ');
        return `srcset="${rewritten}"`;
    });

    // 6. Remove <base> tags — they would break our rewriting.
    out = out.replace(/<base\b[^>]*>/gi, '');

    // 7. Inject the fetch/XHR patch script right after <head> opening.
    const injected = buildInjectedScript(proxyPath, baseUrl.hostname);
    out = out.replace(/<head([^>]*)>/i, `<head$1>${injected}`);

    return out;
}

/** Rewrites URLs inside CSS (for .css responses). */
export function rewriteCss(css: string, baseUrl: URL, proxyPath: string): string {
    const proxyFor = (raw: string): string => {
        if (!raw || raw.startsWith('data:') || raw.startsWith('blob:')) return raw;
        try {
            const abs = new URL(raw, baseUrl);
            if (abs.hostname === baseUrl.hostname || shouldProxyUrl(abs.toString())) {
                return `${proxyPath}?url=${encodeURIComponent(abs.toString())}`;
            }
            return raw;
        } catch {
            return raw;
        }
    };
    return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (_m, _q: string, url: string) => {
        return `url("${proxyFor(url.trim()).replace(/"/g, '\\"')}")`;
    });
}

/** Reads a stream with a byte cap. Returns null if exceeded. */
async function readLimited(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array | null> {
    if (!body) return new Uint8Array(0);
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                return null;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
    }
    return out;
}

/** Fetches the upstream URL and returns a Response ready to send to the client. */
export async function proxyFetch(targetUrl: string, signal: AbortSignal): Promise<Response> {
    const cfg = kawaiiProxyConfig();
    const target = validateProxyTarget(targetUrl);
    const started = performance.now();

    const upstream = await fetch(target, {
        method: 'GET',
        redirect: 'follow',
        signal: AbortSignal.any([signal, AbortSignal.timeout(cfg.timeoutMs)]),
        headers: {
            'user-agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
            'accept-language': 'ar,en;q=0.9',
            referer: `${target.protocol}//${target.host}/`,
        },
    });

    if (!upstream.ok && upstream.status !== 304) {
        await upstream.body?.cancel();
        throw new ProxyError(
            upstream.status >= 500 ? 502 : upstream.status,
            'UPSTREAM_ERROR',
            `Upstream answered HTTP ${upstream.status}`,
        );
    }

    const contentType = (upstream.headers.get('content-type') ?? 'application/octet-stream').toLowerCase();
    const isHtml = contentType.includes('text/html') || contentType.includes('application/xhtml');
    const isCss = contentType.includes('text/css');

    const buf = await readLimited(upstream.body, cfg.maxBytes);
    if (buf === null) {
        throw new ProxyError(413, 'UPSTREAM_TOO_LARGE', `Upstream response exceeded ${cfg.maxBytes} bytes`);
    }

    const headers = sanitizeResponseHeaders(upstream.headers);
    headers['cache-control'] = 'no-store';

    let body: Uint8Array;
    if (isHtml) {
        const html = new TextDecoder('utf-8').decode(buf);
        const rewritten = rewriteHtml(html, target, cfg.path);
        body = new TextEncoder().encode(rewritten);
        headers['content-type'] = 'text/html; charset=utf-8';
    } else if (isCss) {
        const css = new TextDecoder('utf-8').decode(buf);
        const rewritten = rewriteCss(css, target, cfg.path);
        body = new TextEncoder().encode(rewritten);
        headers['content-type'] = 'text/css; charset=utf-8';
    } else {
        body = buf;
        headers['content-type'] = contentType;
    }

    delete headers['content-length'];
    delete headers['x-frame-options'];
    delete headers['content-security-policy'];

    log.debug('proxied', {
        target: target.toString(),
        contentType,
        bytes: body.byteLength,
        ms: Math.round(performance.now() - started),
    });

    // Uint8Array's underlying ArrayBuffer is a valid BodyInit. Slice exactly
    // the viewed region in case the Uint8Array is a view on a larger buffer.
    const arrayBuffer = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
    return new Response(arrayBuffer, { status: upstream.status, headers });
}
