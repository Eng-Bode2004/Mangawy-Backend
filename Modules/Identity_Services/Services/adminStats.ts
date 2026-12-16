import mongoose from 'mongoose';
import { env } from '../../../config/env';
import { AdminAuditLog, AuthIdentity, Role, User, UserProfile, UserSession } from '../Models';
import { sessionDto } from './serializers';

const DAY = 24 * 3600 * 1000;
const startedAt = new Date();

/** Users who used a session in the last `ms` (DAU / WAU / MAU). */
async function activeUsers(ms: number) {
  const ids = await UserSession.distinct('user_id', { last_used_at: { $gt: new Date(Date.now() - ms) } });
  return ids.length;
}

/** Everything the dashboard overview shows from the Identity data. */
export async function overviewStats() {
  const now = Date.now();
  const since30 = new Date(now - 30 * DAY);
  const [total, byStatusRaw, verified, newToday, new7, new30, dau, wau, mau, activeSessions, signupsRaw, rolesRaw, providersRaw, recent] = await Promise.all([
    User.countDocuments({ account_status: { $ne: 'DELETED' } }),
    User.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$account_status', n: { $sum: 1 } } }]),
    User.countDocuments({ email_verified: true, account_status: { $ne: 'DELETED' } }),
    User.countDocuments({ created_at: { $gt: new Date(now - DAY) } }),
    User.countDocuments({ created_at: { $gt: new Date(now - 7 * DAY) } }),
    User.countDocuments({ created_at: { $gt: since30 } }),
    activeUsers(DAY),
    activeUsers(7 * DAY),
    activeUsers(30 * DAY),
    UserSession.countDocuments({ status: 'ACTIVE', expires_at: { $gt: new Date() } }),
    User.aggregate<{ _id: string; n: number }>([
      { $match: { created_at: { $gt: since30 } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$created_at' } }, n: { $sum: 1 } } },
    ]),
    User.aggregate<{ _id: string; n: number }>([{ $unwind: '$roles' }, { $group: { _id: '$roles.role_id', n: { $sum: 1 } } }]),
    AuthIdentity.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$provider', n: { $sum: 1 } } }]),
    User.find().sort({ created_at: -1 }).limit(8).lean(),
  ]);

  // A day-by-day series with zeros, oldest first.
  const perDay = new Map(signupsRaw.map((r) => [r._id, r.n]));
  const signups = Array.from({ length: 30 }, (_, i) => {
    const d = new Date(now - (29 - i) * DAY).toISOString().slice(0, 10);
    return { date: d, count: perDay.get(d) ?? 0 };
  });
  const roleNames = new Map((await Role.find({}, { name: 1 }).lean()).map((r) => [r._id, r.name]));
  const profiles = await UserProfile.find({ user_id: { $in: recent.map((u) => u._id) } }, { user_id: 1, display_name: 1 }).lean();

  return {
    users: {
      total,
      verified,
      byStatus: Object.fromEntries(byStatusRaw.map((r) => [r._id, r.n])) as Record<string, number>,
      newToday,
      new7Days: new7,
      new30Days: new30,
      dau,
      wau,
      mau,
      activeSessions,
    },
    signups,
    roles: rolesRaw.map((r) => ({ role: roleNames.get(r._id) ?? r._id, count: r.n })).sort((a, b) => b.count - a.count),
    providers: providersRaw.map((p) => ({ provider: p._id, count: p.n })),
    recentUsers: recent.map((u) => ({
      id: u._id,
      username: u.username,
      displayName: profiles.find((p) => p.user_id === u._id)?.display_name ?? u.username,
      accountStatus: u.account_status,
      createdAt: u.created_at.toISOString(),
    })),
  };
}

/** Backend, database and mail health for the System page. */
export async function systemHealth() {
  const db = mongoose.connection.db;
  let dbOk = false;
  let pingMs: number | null = null;
  const collections: Record<string, number> = {};
  let dbSizeBytes: number | null = null;
  if (db) {
    const t = performance.now();
    try {
      await db.admin().ping();
      dbOk = true;
      pingMs = Math.round(performance.now() - t);
      for (const c of await db.listCollections({}, { nameOnly: true }).toArray()) {
        collections[c.name] = await db.collection(c.name).estimatedDocumentCount();
      }
      const stats = (await db.stats()) as { dataSize?: number; storageSize?: number };
      dbSizeBytes = stats.storageSize ?? stats.dataSize ?? null;
    } catch {
      dbOk = false;
    }
  }
  const mem = process.memoryUsage();
  return {
    status: dbOk ? 'ok' : 'degraded',
    environment: env.isProd ? 'production' : 'development',
    startedAt: startedAt.toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    runtime: { bun: typeof Bun !== 'undefined' ? Bun.version : null, node: process.version, platform: process.platform },
    memory: { rssMb: Math.round(mem.rss / 1048576), heapUsedMb: Math.round(mem.heapUsed / 1048576), heapTotalMb: Math.round(mem.heapTotal / 1048576) },
    database: { ok: dbOk, pingMs, name: db?.databaseName ?? null, sizeBytes: dbSizeBytes, collections },
    mail: { configured: !!env.smtp.host, host: env.smtp.host || null, from: env.mailFrom },
    security: {
      accessTokenMinutes: Math.round(env.accessTokenTtlSeconds / 60),
      refreshTokenDays: env.refreshTokenTtlDays,
      lockAfterFailures: env.maxFailedLogins,
      lockMinutes: env.lockMinutes,
      adminEmails: env.adminEmails.map((e) => e.replace(/^(.{2})[^@]*(@.*)$/, '$1***$2')),
    },
    auditEntries: await AdminAuditLog.estimatedDocumentCount(),
  };
}

/** A user's sign-ins (most recent first), active and ended. */
export async function userSessions(userId: string) {
  const rows = await UserSession.find({ user_id: userId }).sort({ created_at: -1 }).limit(30).lean();
  return rows.map((s) => ({ ...sessionDto(s), kind: s.kind ?? 'APP', status: s.status, revokedAt: s.revoked_at?.toISOString() ?? null }));
}
