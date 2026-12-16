import { env } from '../../../config/env';
import { AppError, notFound } from '../../../common/errors';
import { randomToken, safeEqual, sha256 } from '../../../common/crypto';
import { User, UserSession } from '../Models';
import type { DeviceInfo } from './devices';
import { signToken } from './tokens';

// A session = one signed-in device. The client gets a short-lived access
// token (JWT) and a refresh token "<sessionId>.<secret>". Only the secret's
// SHA-256 is stored. Each refresh rotates the secret; presenting an old one
// means it leaked, so the whole session is revoked.

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  /** Seconds until the access token expires. */
  expiresIn: number;
  sessionId: string;
}

/** Admin dashboard sessions last 12 hours; app sessions REFRESH_TOKEN_TTL_DAYS. */
const refreshExpiry = (kind: 'APP' | 'ADMIN' = 'APP') =>
  new Date(Date.now() + (kind === 'ADMIN' ? 12 * 3600 * 1000 : env.refreshTokenTtlDays * 24 * 3600 * 1000));

async function tokensFor(userId: string, sessionId: string, secret: string): Promise<TokenPair> {
  return {
    accessToken: await signToken('access', userId, { sid: sessionId }),
    refreshToken: `${sessionId}.${secret}`,
    expiresIn: env.accessTokenTtlSeconds,
    sessionId,
  };
}

export async function startSession(userId: string, device: DeviceInfo, kind: 'APP' | 'ADMIN' = 'APP'): Promise<TokenPair> {
  const secret = randomToken(32);
  const session = await UserSession.create({ user_id: userId, refresh_token_hash: sha256(secret), expires_at: refreshExpiry(kind), kind, ...device });
  await User.updateOne({ _id: userId }, { $set: { last_login_at: new Date() } });
  return tokensFor(userId, session._id, secret);
}

export async function refreshSession(refreshToken: string, device?: Partial<DeviceInfo>): Promise<TokenPair> {
  const dot = refreshToken.indexOf('.');
  const sessionId = refreshToken.slice(0, dot);
  const secret = refreshToken.slice(dot + 1);
  const invalid = new AppError('INVALID_TOKEN', 'Please sign in again.');
  if (dot <= 0 || !secret) throw invalid;
  const session = await UserSession.findById(sessionId).select('+refresh_token_hash');
  if (!session || session.status !== 'ACTIVE') throw invalid;
  if (session.expires_at.getTime() <= Date.now()) {
    session.status = 'EXPIRED';
    await session.save();
    throw invalid;
  }
  if (!safeEqual(session.refresh_token_hash, sha256(secret))) {
    // An old refresh token came back: treat the session as stolen.
    session.status = 'REVOKED';
    session.revoked_at = new Date();
    await session.save();
    throw invalid;
  }
  const user = await User.findById(session.user_id, { account_status: 1 }).lean();
  if (!user || !['PENDING', 'ACTIVE'].includes(user.account_status)) {
    await revokeSession(session._id);
    throw new AppError('ACCOUNT_DISABLED', 'This account cannot sign in.');
  }
  const next = randomToken(32);
  session.refresh_token_hash = sha256(next);
  session.last_used_at = new Date();
  // Admin sessions keep their fixed end time; app sessions slide.
  if (session.kind !== 'ADMIN') session.expires_at = refreshExpiry();
  if (device?.ip_address) session.ip_address = device.ip_address;
  await session.save();
  return tokensFor(session.user_id, session._id, next);
}

export async function revokeSession(sessionId: string, userId?: string) {
  const filter = userId ? { _id: sessionId, user_id: userId } : { _id: sessionId };
  const res = await UserSession.updateOne({ ...filter, status: 'ACTIVE' }, { $set: { status: 'REVOKED', revoked_at: new Date() } });
  if (userId && !res.matchedCount && !(await UserSession.exists(filter))) throw notFound('Session');
}

/** Signs a user out everywhere (optionally keeping one session). */
export async function revokeAllSessions(userId: string, exceptSessionId?: string) {
  const filter: Record<string, unknown> = { user_id: userId, status: 'ACTIVE' };
  if (exceptSessionId) filter._id = { $ne: exceptSessionId };
  const res = await UserSession.updateMany(filter, { $set: { status: 'REVOKED', revoked_at: new Date() } });
  return res.modifiedCount;
}

export async function listSessions(userId: string) {
  return UserSession.find({ user_id: userId, status: 'ACTIVE', expires_at: { $gt: new Date() } }).sort({ last_used_at: -1 }).lean();
}

/** Used by the auth middleware on every request. */
export async function activeSession(sessionId: string, userId: string) {
  const s = await UserSession.findOne({ _id: sessionId, user_id: userId, status: 'ACTIVE', expires_at: { $gt: new Date() } }, { last_used_at: 1, kind: 1 }).lean();
  if (!s) return null;
  // Record activity at most every 5 minutes.
  if (!s.last_used_at || Date.now() - s.last_used_at.getTime() > 5 * 60_000) {
    await UserSession.updateOne({ _id: sessionId }, { $set: { last_used_at: new Date() } });
  }
  return s;
}
