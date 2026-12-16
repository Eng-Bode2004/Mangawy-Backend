import { Schema, model } from 'mongoose';
import { tableOptions, uuidId } from './shared';

export interface IAdminAuditLog {
  _id: string;
  /** Who did it (null for the system, e.g. a failed sign-in by an unknown email). */
  actor_id: string | null;
  actor_name: string | null;
  /** e.g. admin.login, user.status, role.grant, role.create, security.2fa_enabled */
  action: string;
  target_type: string | null;
  target_id: string | null;
  details: Record<string, unknown>;
  ip_address: string | null;
  user_agent: string | null;
  created_at: Date;
}

/** Admin activity log / audit trail. Append-only. */
const adminAuditLogSchema = new Schema<IAdminAuditLog>(
  {
    _id: uuidId,
    actor_id: { type: String, ref: 'User', default: null },
    actor_name: { type: String, default: null },
    action: { type: String, required: true, maxlength: 80 },
    target_type: { type: String, default: null },
    target_id: { type: String, default: null },
    details: { type: Schema.Types.Mixed, default: () => ({}) },
    ip_address: { type: String, default: null },
    user_agent: { type: String, maxlength: 500, default: null },
  },
  tableOptions('admin_audit_logs', 'created'),
);
adminAuditLogSchema.index({ created_at: -1 });
adminAuditLogSchema.index({ actor_id: 1, created_at: -1 });
adminAuditLogSchema.index({ action: 1, created_at: -1 });

export const AdminAuditLog = model<IAdminAuditLog>('AdminAuditLog', adminAuditLogSchema);
