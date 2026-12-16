import { Schema, model } from 'mongoose';
import { tableOptions } from './shared';

export interface IAdminLoginChallenge {
  /** Opaque random token the dashboard holds between steps. */
  _id: string;
  email: string;
  /** null while the admin account doesn't exist yet (first sign-in). */
  user_id: string | null;
  /** First sign-in only: Argon2id of the chosen password, saved when the code is confirmed. */
  pending_password_hash: string | null;
  stage: 'EMAIL_CODE' | 'TOTP';
  code_hash: string;
  attempts: number;
  ip_address: string | null;
  last_sent_at: Date;
  expires_at: Date;
  created_at: Date;
}

/**
 * An admin sign-in in progress: password ✓ → emailed code → (authenticator
 * code). Not in the Identity data model; MongoDB removes expired rows.
 */
const adminLoginChallengeSchema = new Schema<IAdminLoginChallenge>(
  {
    _id: { type: String, required: true },
    email: { type: String, required: true, lowercase: true },
    user_id: { type: String, ref: 'User', default: null },
    pending_password_hash: { type: String, default: null, select: false },
    stage: { type: String, enum: ['EMAIL_CODE', 'TOTP'], required: true, default: 'EMAIL_CODE' },
    code_hash: { type: String, required: true },
    attempts: { type: Number, required: true, default: 0 },
    ip_address: { type: String, default: null },
    last_sent_at: { type: Date, required: true, default: () => new Date() },
    expires_at: { type: Date, required: true },
  },
  tableOptions('admin_login_challenges', 'created'),
);
adminLoginChallengeSchema.index({ expires_at: 1 }, { expireAfterSeconds: 0 });
adminLoginChallengeSchema.index({ email: 1, created_at: -1 });

export const AdminLoginChallenge = model<IAdminLoginChallenge>('AdminLoginChallenge', adminLoginChallengeSchema);
