import { Schema, model } from 'mongoose';
import { tableOptions, uuidId } from './shared';

export interface IAdminIpRule {
  _id: string;
  /** One IP address (IPv4 or IPv6) or an IPv4 range in CIDR form, e.g. 41.33.12.0/24. */
  value: string;
  /** Where it is, so admins know what it is for ("Office", "Home"). */
  label: string | null;
  created_by: string | null;
  created_at: Date;
}

/**
 * Admin IP allow-list. While it has at least one row, the admin dashboard
 * (sign-in and every /admin API call) only works from these addresses.
 */
const adminIpRuleSchema = new Schema<IAdminIpRule>(
  {
    _id: uuidId,
    value: { type: String, required: true, maxlength: 64 },
    label: { type: String, default: null, maxlength: 80 },
    created_by: { type: String, ref: 'User', default: null },
  },
  tableOptions('admin_ip_rules', 'created'),
);
adminIpRuleSchema.index({ value: 1 }, { unique: true });

export const AdminIpRule = model<IAdminIpRule>('AdminIpRule', adminIpRuleSchema);
