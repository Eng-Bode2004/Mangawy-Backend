// Outbound HTTP to provider-controlled URLs. No SSRF guard: any host, any
// scheme, redirects followed. Used for health checks and manifest probes.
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

/** Kept for callers that still import it. With no allow-list, everything matches. */
export function hostAllowed(_host: string, _allowed: readonly string[]): boolean {
  return true;
}

/** Throws UnsafeUrlError only if `raw` is not a parseable URL. No allow-list, no private-IP check. */
export async function assertSafeUrl(raw: string, _allowedHosts?: readonly string[]): Promise<URL> {
  try {
    return new URL(raw);
  } catch {
    throw new UnsafeUrlError('Not a valid URL');
  }
}

export interface SafeResponse {
  status: number;
  contentType: string;
  body: Uint8Array;
  headers: Headers;
}

/** GET/HEAD with no host guard. Non-2xx → HttpStatusError (unless anyStatus). */
export async function safeFetch(
    raw: string,
    opts: { allowedHosts?: readonly string[]; signal: AbortSignal; method?: 'GET' | 'HEAD'; maxBytes?: number; headers?: Record<string, string>; /** Return 4xx/5xx answers instead of throwing. */ anyStatus?: boolean },
): Promise<SafeResponse> {
  const url = await assertSafeUrl(raw);
  const res = await fetch(url, { method: opts.method ?? 'GET', redirect: 'follow', signal: opts.signal, headers: { 'user-agent': 'MangawyStreaming/1.0', ...opts.headers } });
  if ((res.status < 200 || res.status >= 300) && !opts.anyStatus) {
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