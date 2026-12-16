import { SignJWT, jwtVerify, errors as joseErrors } from 'jose';
import { env } from '../../../config/env';
import { AppError } from '../../../common/errors';

// Short-lived signed tokens (HS256). Refresh tokens are NOT JWTs: they are
// random secrets stored hashed in user_sessions so they can be revoked.

const key = new TextEncoder().encode(env.jwtSecret);
const ISSUER = 'mangawy';

export type TokenPurpose = 'access' | 'verify_email' | 'password_reset' | 'two_factor';

const TTL: Record<TokenPurpose, string> = {
  access: `${env.accessTokenTtlSeconds}s`,
  verify_email: '24h',
  password_reset: '1h',
  two_factor: '5m',
};

export async function signToken(purpose: TokenPurpose, sub: string, claims: Record<string, unknown> = {}) {
  return new SignJWT({ ...claims, typ: purpose })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuer(ISSUER)
    .setAudience(purpose)
    .setIssuedAt()
    .setExpirationTime(TTL[purpose])
    .sign(key);
}

export async function verifyToken<T extends Record<string, unknown> = Record<string, unknown>>(purpose: TokenPurpose, token: string) {
  try {
    const { payload } = await jwtVerify(token, key, { issuer: ISSUER, audience: purpose, algorithms: ['HS256'] });
    if (payload.typ !== purpose || typeof payload.sub !== 'string') throw new Error('wrong token type');
    return payload as T & { sub: string; exp: number; iat: number };
  } catch (e) {
    const expired = e instanceof joseErrors.JWTExpired;
    throw new AppError(purpose === 'access' ? 'UNAUTHENTICATED' : 'INVALID_TOKEN', expired ? 'This link or token has expired.' : 'This link or token is not valid.');
  }
}
