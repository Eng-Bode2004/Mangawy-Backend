import { createHmac, randomInt } from 'node:crypto';
import { env } from '../../../config/env';
import { AppError } from '../../../common/errors';
import { safeEqual } from '../../../common/crypto';
import { EmailCode, type EmailCodePurpose } from '../Models';

// One-time email codes. Each new code replaces the previous one for the same
// purpose; a code works once, for OTP_TTL_MINUTES, with OTP_MAX_ATTEMPTS tries.

/** Keyed hash: a leaked database alone can't be brute-forced back into codes. */
const hashCode = (userId: string, purpose: string, code: string) =>
  createHmac('sha256', env.jwtSecret).update(`${userId}:${purpose}:${code}`).digest('hex');

const newCode = () => String(randomInt(0, 10 ** env.otpLength)).padStart(env.otpLength, '0');

/** Creates a fresh code (the old one stops working). Respects the resend wait. */
export async function issueCode(userId: string, purpose: EmailCodePurpose) {
  const last = await EmailCode.findOne({ user_id: userId, purpose, consumed_at: null }).sort({ created_at: -1 }).lean();
  if (last && Date.now() - last.created_at.getTime() < env.otpResendSeconds * 1000) {
    const retryAfterSeconds = Math.ceil(env.otpResendSeconds - (Date.now() - last.created_at.getTime()) / 1000);
    throw new AppError('RATE_LIMITED', 'A code was just sent. Wait a moment before asking for another.', { details: { retryAfterSeconds } });
  }
  await EmailCode.deleteMany({ user_id: userId, purpose });
  const code = newCode();
  await EmailCode.create({
    user_id: userId,
    purpose,
    code_hash: hashCode(userId, purpose, code),
    expires_at: new Date(Date.now() + env.otpTtlMinutes * 60_000),
  });
  return code;
}

/** Checks a code and uses it up. Wrong codes count toward the attempt limit. */
export async function consumeCode(userId: string, purpose: EmailCodePurpose, code: string) {
  const wrong = new AppError('INVALID_TOKEN', 'That code is wrong or has expired.', { field: 'code' });
  const row = await EmailCode.findOne({ user_id: userId, purpose, consumed_at: null, expires_at: { $gt: new Date() } }).sort({ created_at: -1 });
  if (!row) throw wrong;
  if (row.attempts >= env.otpMaxAttempts) {
    throw new AppError('INVALID_TOKEN', 'Too many wrong tries. Ask for a new code.', { field: 'code', details: { reason: 'TOO_MANY_ATTEMPTS' } });
  }
  if (!safeEqual(row.code_hash, hashCode(userId, purpose, code.trim()))) {
    row.attempts += 1;
    await row.save();
    throw wrong;
  }
  row.consumed_at = new Date();
  await row.save();
}
