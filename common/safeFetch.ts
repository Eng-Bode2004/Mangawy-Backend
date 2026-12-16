// Outbound HTTP to provider-controlled URLs, guarded against SSRF:
// HTTPS only, host must be on the provider's allow-list, the host must not
// resolve to a private/loopback address, redirects are not followed, and the
// body is capped. Used for health checks and manifest probes.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { env } from '../config/env';

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
  ) {
    super(`HTTP ${status}`);
    this.name = 'HttpStatusError';
  }
}

/** `a.example.com` matches entry `a.example.com`; entry `.example.com` matches any subdomain. */
export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const h = host.toLowerCase();
  return allowed.some((entry) => {
    const e = entry.toLowerCase().trim();
    if (!e) return false;
    return e.startsWith('.') ? h.endsWith(e) && h.length > e.length : h === e;
  });
}

function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v === '::1' || v === '::') return true;
    if (v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')) return true;
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return mapped ? isPrivateAddress(mapped[1]!) : false;
  }
  const [a = 0, b = 0] = ip.split('.').map(Number);
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

/** Throws UnsafeUrlError unless `raw` is a URL we may call. */
export async function assertSafeUrl(raw: string, allowedHosts: readonly string[]): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError('Not a valid URL');
  }
  const allowPrivate = env.streaming.allowPrivateOrigins;
  if (url.protocol !== 'https:' && !(allowPrivate && url.protocol === 'http:')) throw new UnsafeUrlError('Only HTTPS URLs are allowed');
  if (url.username || url.password) throw new UnsafeUrlError('Credentials in URLs are not allowed');
  if (!hostAllowed(url.hostname, allowedHosts)) throw new UnsafeUrlError(`Host ${url.hostname} is not on the provider's allow-list`);
  if (!allowPrivate) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
    if (!addrs.length) throw new UnsafeUrlError(`Host ${url.hostname} does not resolve`);
    if (addrs.some((a) => isPrivateAddress(a.address))) throw new UnsafeUrlError(`Host ${url.hostname} resolves to a private address`);
  }
  return url;
}

export interface SafeResponse {
  status: number;
  contentType: string;
  body: Uint8Array;
  headers: Headers;
}

/** GET/HEAD with the guards above. Non-2xx → HttpStatusError. */
export async function safeFetch(
  raw: string,
  opts: { allowedHosts: readonly string[]; signal: AbortSignal; method?: 'GET' | 'HEAD'; maxBytes?: number; headers?: Record<string, string> },
): Promise<SafeResponse> {
  const url = await assertSafeUrl(raw, opts.allowedHosts);
  const res = await fetch(url, { method: opts.method ?? 'GET', redirect: 'manual', signal: opts.signal, headers: { 'user-agent': 'MangawyStreaming/1.0', ...opts.headers } });
  if (res.status >= 300 && res.status < 400) throw new UnsafeUrlError('The provider answered with a redirect; redirects are not followed');
  if (res.status < 200 || res.status >= 300) {
    await res.body?.cancel();
    throw new HttpStatusError(res.status, url.toString());
  }
  const max = opts.maxBytes ?? 2 * 1024 * 1024;
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body && opts.method !== 'HEAD') {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
  }
  const body = new Uint8Array(Math.min(size, max));
  let off = 0;
  for (const c of chunks) {
    body.set(c.subarray(0, body.length - off), off);
    off += c.byteLength;
  }
  return { status: res.status, contentType: (res.headers.get('content-type') ?? '').toLowerCase(), body, headers: res.headers };
}
