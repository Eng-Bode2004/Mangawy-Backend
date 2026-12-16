// 19. Audit module: append-only audit_logs (who did what), and
// application_errors (failures worth looking at, e.g. a provider timing out).
import type { Request } from 'express';
import { Schema, model } from 'mongoose';
import { ref, tableOptions, uuidId } from '../Identity_Services/Models/shared';
import { logger } from '../../infrastructure/observability';

const log = logger('audit');

export const ACTOR_TYPES = ['USER', 'ADMIN', 'SYSTEM', 'WORKER'] as const;

export interface IAuditLog {
  _id: string;
  actor_user_id: string | null;
  actor_type: (typeof ACTOR_TYPES)[number];
  action: string;
  entity_type: string;
  entity_id: string | null;
  old_values: Record<string, unknown> | null;
  new_values: Record<string, unknown> | null;
  ip_address: string | null;
  user_agent: string | null;
  request_id: string | null;
  created_at: Date;
}

/** 19.1 audit_logs. Never store passwords, tokens or payment details here. */
const auditLogSchema = new Schema<IAuditLog>(
  {
    _id: uuidId,
    actor_user_id: ref('User', false),
    actor_type: { type: String, enum: ACTOR_TYPES, required: true },
    action: { type: String, required: true, maxlength: 150, index: true },
    entity_type: { type: String, required: true, maxlength: 100 },
    entity_id: { type: String, default: null, index: true },
    old_values: { type: Schema.Types.Mixed, default: null },
    new_values: { type: Schema.Types.Mixed, default: null },
    ip_address: { type: String, maxlength: 45, default: null },
    user_agent: { type: String, maxlength: 500, default: null },
    request_id: { type: String, maxlength: 100, default: null },
  },
  tableOptions('audit_logs', 'created'),
);
auditLogSchema.index({ created_at: -1 });
// Append-only for the application: block updates and deletes through Mongoose.
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'deleteOne', 'deleteMany', 'findOneAndDelete'] as const) {
  auditLogSchema.pre(op, function () {
    throw new Error('audit_logs are append-only');
  });
}
export const AuditLog = model<IAuditLog>('AuditLog', auditLogSchema);

export interface IApplicationError {
  _id: string;
  error_code: string;
  service_name: string;
  message: string;
  stack_trace: string | null;
  request_id: string | null;
  user_id: string | null;
  metadata: Record<string, unknown>;
  occurred_at: Date;
}

/** 19.3 application_errors (kept 30 days). */
const applicationErrorSchema = new Schema<IApplicationError>(
  {
    _id: uuidId,
    error_code: { type: String, required: true, maxlength: 100 },
    service_name: { type: String, required: true, maxlength: 100 },
    message: { type: String, required: true, maxlength: 2000 },
    stack_trace: { type: String, default: null, select: false },
    request_id: { type: String, maxlength: 100, default: null },
    user_id: ref('User', false),
    metadata: { type: Schema.Types.Mixed, default: {} },
    occurred_at: { type: Date, required: true, default: () => new Date() },
  },
  tableOptions('application_errors', 'none'),
);
applicationErrorSchema.index({ service_name: 1, occurred_at: -1 });
applicationErrorSchema.index({ 'metadata.provider_id': 1, occurred_at: -1 });
applicationErrorSchema.index({ occurred_at: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });
export const ApplicationError = model<IApplicationError>('ApplicationError', applicationErrorSchema);

const requestIdOf = (req?: Request | null) => (req?.get('x-request-id') ?? null)?.slice(0, 100) ?? null;

/** Appends one audit row. Never throws. */
export async function recordAudit(
  req: Request | null,
  e: { action: string; entityType: string; entityId?: string | null; actorType?: IAuditLog['actor_type']; actorId?: string | null; oldValues?: Record<string, unknown> | null; newValues?: Record<string, unknown> | null },
) {
  try {
    const actorId = e.actorId ?? req?.auth?.userId ?? null;
    await AuditLog.create({
      actor_user_id: actorId,
      actor_type: e.actorType ?? (req?.auth?.sessionKind === 'ADMIN' ? 'ADMIN' : actorId ? 'USER' : 'SYSTEM'),
      action: e.action,
      entity_type: e.entityType,
      entity_id: e.entityId ?? null,
      old_values: e.oldValues ?? null,
      new_values: e.newValues ?? null,
      ip_address: req?.ip?.replace(/^::ffff:/, '') ?? null,
      user_agent: req?.get('user-agent')?.slice(0, 500) ?? null,
      request_id: requestIdOf(req),
    });
  } catch (err) {
    log.error('audit write failed', { action: e.action, error: (err as Error).message });
  }
}

/** Records a failure for operators. Never throws. */
export async function recordError(e: { code: string; service: string; message: string; userId?: string | null; metadata?: Record<string, unknown>; stack?: string }) {
  try {
    await ApplicationError.create({
      error_code: e.code,
      service_name: e.service,
      message: e.message.slice(0, 2000),
      stack_trace: e.stack ?? null,
      user_id: e.userId ?? null,
      metadata: e.metadata ?? {},
    });
  } catch (err) {
    log.error('error log write failed', { code: e.code, error: (err as Error).message });
  }
}

export async function syncAuditIndexes() {
  await Promise.all([AuditLog.syncIndexes(), ApplicationError.syncIndexes()]);
}
