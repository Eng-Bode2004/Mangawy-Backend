// Signed, short-lived playback URLs for files Mangawy serves itself.
// A token names the playback session, the storage provider and the key (or
// key prefix, for an HLS/DASH package) it unlocks, and when it stops working.
// The session must also still be ACTIVE in the database (checked per request).
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../../config/env';

export interface PlaybackClaims {
  /** streaming_sessions id */
  sid: string;
  /** storage_providers id */
  spid: string;
  /** Exact key, or a prefix ending in "/" for a package folder. */
  p: string;
  /** Expiry, seconds since epoch. */
  e: number;
}

const key = createHash('sha256').update(`mangawy-playback-url:${env.jwtSecret}`).digest();
const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const mac = (data: string) => createHmac('sha256', key).update(data).digest();

export function signPlayback(claims: PlaybackClaims): string {
  const body = b64(JSON.stringify(claims));
  return `${body}.${b64(mac(body))}`;
}

export type VerifyResult = { ok: true; claims: PlaybackClaims } | { ok: false; reason: 'MALFORMED' | 'BAD_SIGNATURE' | 'EXPIRED' };

export function verifyPlayback(token: string, nowMs = Date.now()): VerifyResult {
  const [body, sig] = token.split('.');
  if (!body || !sig || token.length > 2048) return { ok: false, reason: 'MALFORMED' };
  const expected = mac(body);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'BAD_SIGNATURE' };
  let claims: PlaybackClaims;
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'MALFORMED' };
  }
  if (typeof claims.sid !== 'string' || typeof claims.p !== 'string' || typeof claims.e !== 'number') return { ok: false, reason: 'MALFORMED' };
  if (claims.e * 1000 <= nowMs) return { ok: false, reason: 'EXPIRED' };
  return { ok: true, claims };
}

/** Does the token's scope cover `key`? */
export function scopeCovers(scope: string, key: string): boolean {
  return scope.endsWith('/') ? key.startsWith(scope) && key.length > scope.length : key === scope;
}
