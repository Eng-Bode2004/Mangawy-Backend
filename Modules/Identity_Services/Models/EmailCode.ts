import { Schema, model } from 'mongoose';
import { ref, tableOptions, uuidId } from './shared';

export const EMAIL_CODE_PURPOSES = ['VERIFY_EMAIL', 'PASSWORD_RESET'] as const;
export type EmailCodePurpose = (typeof EMAIL_CODE_PURPOSES)[number];

export interface IEmailCode {
  _id: string;
  user_id: string;
  purpose: EmailCodePurpose;
  /** HMAC-SHA256 of the code; the code itself is never stored. */
  code_hash: string;
  attempts: number;
  expires_at: Date;
  consumed_at: Date | null;
  created_at: Date;
}

/**
 * One-time codes sent by email (OTP). Not in the Identity data model: added
 * for the app's "enter the code" screens. MongoDB deletes rows once expired.
 */
const emailCodeSchema = new Schema<IEmailCode>(
  {
    _id: uuidId,
    user_id: ref('User'),
    purpose: { type: String, enum: EMAIL_CODE_PURPOSES, required: true },
    code_hash: { type: String, required: true },
    attempts: { type: Number, required: true, default: 0 },
    expires_at: { type: Date, required: true },
    consumed_at: { type: Date, default: null },
  },
  tableOptions('email_codes', 'created'),
);

emailCodeSchema.index({ user_id: 1, purpose: 1, created_at: -1 });
emailCodeSchema.index({ expires_at: 1 }, { expireAfterSeconds: 0 });

export const EmailCode = model<IEmailCode>('EmailCode', emailCodeSchema);
