import type { Request } from 'express';
import { AdminAuditLog, User } from '../Models';

export interface AuditEntry {
  action: string;
  actorId?: string | null;
  targetType?: string;
  targetId?: string;
  details?: Record<string, unknown>;
}

/** Writes one audit row. Never throws: a logging failure must not break the action. */
export async function audit(req: Request | null, entry: AuditEntry) {
  try {
    const actorId = entry.actorId ?? req?.auth?.userId ?? null;
    const actor = actorId ? await User.findById(actorId, { username: 1 }).lean() : null;
    await AdminAuditLog.create({
      actor_id: actorId,
      actor_name: actor?.username ?? null,
      action: entry.action,
      target_type: entry.targetType ?? null,
      target_id: entry.targetId ?? null,
      details: entry.details ?? {},
      ip_address: req?.ip?.replace(/^::ffff:/, '') ?? null,
      user_agent: req?.get('user-agent')?.slice(0, 500) ?? null,
    });
  } catch (e) {
    console.error('[audit] could not record', entry.action, e);
  }
}

export async function listAudit(q: { page: number; limit: number; action?: string; actorId?: string }) {
  const filter: Record<string, unknown> = {};
  if (q.action) filter.action = { $regex: `^${q.action.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` };
  if (q.actorId) filter.actor_id = q.actorId;
  const [total, rows] = await Promise.all([
    AdminAuditLog.countDocuments(filter),
    AdminAuditLog.find(filter).sort({ created_at: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
  ]);
  return {
    total,
    page: q.page,
    limit: q.limit,
    items: rows.map((r) => ({
      id: r._id,
      action: r.action,
      actorId: r.actor_id,
      actorName: r.actor_name,
      targetType: r.target_type,
      targetId: r.target_id,
      details: r.details,
      ipAddress: r.ip_address,
      userAgent: r.user_agent,
      createdAt: r.created_at.toISOString(),
    })),
  };
}
