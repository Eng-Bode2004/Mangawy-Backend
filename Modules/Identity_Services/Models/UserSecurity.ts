import { Schema, model } from 'mongoose';
import { TWO_FACTOR_METHODS } from '../../../common/constants';
import { ref, tableOptions, uuidId } from './shared';

export interface IUserSecurity {
  _id: string;
  user_id: string;
  two_factor_enabled: boolean;
  two_factor_method: 'TOTP' | 'EMAIL' | null;
  two_factor_secret_encrypted: string | null;
  recovery_codes_hash: string[];
  failed_login_attempts: number;
  locked_until: Date | null;
  last_password_changed_at: Date | null;
  last_security_event_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** 2.5 user_security: 2FA, lockout and password-change bookkeeping. */
const userSecuritySchema = new Schema<IUserSecurity>(
  {
    _id: uuidId,
    user_id: { ...ref('User'), unique: true },
    two_factor_enabled: { type: Boolean, required: true, default: false },
    two_factor_method: { type: String, enum: [...TWO_FACTOR_METHODS, null], default: null },
    /** AES-256-GCM sealed TOTP secret. */
    two_factor_secret_encrypted: { type: String, default: null, select: false },
    /** SHA-256 hashes of unused recovery codes (JSONB in the spec). */
    recovery_codes_hash: { type: [String], default: [], select: false },
    failed_login_attempts: { type: Number, required: true, default: 0, min: 0 },
    locked_until: { type: Date, default: null },
    last_password_changed_at: { type: Date, default: null },
    last_security_event_at: { type: Date, default: null },
  },
  tableOptions('user_security'),
);

export type UserSecurityDoc = IUserSecurity;
export const UserSecurity = model<IUserSecurity>('UserSecurity', userSecuritySchema);
