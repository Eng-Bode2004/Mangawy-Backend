import { Schema, model } from 'mongoose';
import { AUTH_PROVIDERS, type AuthProvider } from '../../../common/constants';
import { ref, tableOptions, uuidId, whenString } from './shared';

export interface IAuthIdentity {
  _id: string;
  user_id: string;
  provider: AuthProvider;
  provider_user_id: string;
  email: string | null;
  password_hash: string | null;
  is_verified: boolean;
  verified_at: Date | null;
  last_authenticated_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** 2.2 auth_identities: one row per login method (email/password, Google, Apple). */
const authIdentitySchema = new Schema<IAuthIdentity>(
  {
    _id: uuidId,
    user_id: ref('User'),
    provider: { type: String, enum: AUTH_PROVIDERS, required: true },
    /** Provider's subject. For EMAIL it is the lowercase email. */
    provider_user_id: { type: String, required: true, maxlength: 255 },
    email: { type: String, trim: true, lowercase: true, maxlength: 255, default: null },
    /** Argon2id. Only for EMAIL; never selected unless asked for. */
    password_hash: { type: String, default: null, select: false },
    is_verified: { type: Boolean, required: true, default: false },
    verified_at: { type: Date, default: null },
    last_authenticated_at: { type: Date, default: null },
  },
  tableOptions('auth_identities'),
);

authIdentitySchema.index({ provider: 1, provider_user_id: 1 }, { unique: true });
authIdentitySchema.index({ provider: 1, email: 1 }, { unique: true, ...whenString('email') });

export type AuthIdentityDoc = IAuthIdentity;
export const AuthIdentity = model<IAuthIdentity>('AuthIdentity', authIdentitySchema);
