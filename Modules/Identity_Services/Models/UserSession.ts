import { Schema, model } from 'mongoose';
import { DEVICE_TYPES, SESSION_STATUSES, type DeviceType } from '../../../common/constants';
import { ref, tableOptions, uuidId } from './shared';

export interface IUserSession {
  _id: string;
  user_id: string;
  refresh_token_hash: string;
  device_name: string | null;
  device_type: DeviceType;
  operating_system: string | null;
  browser: string | null;
  ip_address: string | null;
  user_agent: string | null;
  status: 'ACTIVE' | 'REVOKED' | 'EXPIRED';
  last_used_at: Date | null;
  expires_at: Date;
  revoked_at: Date | null;
  created_at: Date;
}

/** 2.4 user_sessions: one per signed-in device; holds the hashed refresh token. */
const userSessionSchema = new Schema<IUserSession>(
  {
    _id: uuidId,
    user_id: ref('User'),
    refresh_token_hash: { type: String, required: true, select: false },
    device_name: { type: String, maxlength: 150, default: null },
    device_type: { type: String, enum: DEVICE_TYPES, required: true, default: 'OTHER' },
    operating_system: { type: String, maxlength: 100, default: null },
    browser: { type: String, maxlength: 100, default: null },
    ip_address: { type: String, maxlength: 45, default: null },
    user_agent: { type: String, maxlength: 1000, default: null },
    status: { type: String, enum: SESSION_STATUSES, required: true, default: 'ACTIVE' },
    last_used_at: { type: Date, default: () => new Date() },
    expires_at: { type: Date, required: true },
    revoked_at: { type: Date, default: null },
  },
  tableOptions('user_sessions', 'created'),
);

userSessionSchema.index({ user_id: 1, status: 1 });

export type UserSessionDoc = IUserSession;
export const UserSession = model<IUserSession>('UserSession', userSessionSchema);
