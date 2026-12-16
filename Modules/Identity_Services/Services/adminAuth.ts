import { createHmac, randomInt } from 'node:crypto';
import { env } from '../../../config/env';
import { AppError } from '../../../common/errors';
import { burnPasswordCheck, hashPassword, randomToken, safeEqual, verifyPassword } from '../../../common/crypto';
import { renderEmail } from '../../../infrastructure/email/templates';
import { AdminLoginChallenge, AuthIdentity, User, UserSecurity } from '../Models';
import {
  assertNotLocked,
  assertUsable,
  createAccount,
  freeUsername,
  languageOf,
  recordFailure,
  securityRow,
  type IdentityDeps,
} from './auth';
import type { DeviceInfo } from './devices';
import { accessOf, assignRole } from './rbac';
import { startSession, type TokenPair } from './sessions';
import { checkSecondFactor } from './twoFactor';

// Admin dashboard sign-in, in steps:
//   1. email + password            → a code is emailed (every time)
//   2. the emailed code            → signed in, or step 3 when 2FA is on
//   3. authenticator / recovery code
// First sign-in for an email in ADMIN_EMAILS with no password yet: the
// password typed in step 1 becomes the admin password, but only once the
// code from that inbox is confirmed in step 2.

const CHALLENGE_MINUTES = 10;
const MAX_TRIES = 5;

export type AdminStep =
  | { step: 'EMAIL_CODE'; challengeToken: string; firstTimeSetup: boolean; emailHint: string; expiresInSeconds: number }
  | { step: 'TOTP'; challengeToken: string; expiresInSeconds: number }
  | { step: 'DONE'; tokens: TokenPair; userId: string };

const hashCode = (challengeId: string, code: string) => createHmac('sha256', env.jwtSecret).update(`admin:${challengeId}:${code}`).digest('hex');
const newCode = () => String(randomInt(0, 10 ** env.otpLength)).padStart(env.otpLength, '0');
const maskEmail = (e: string) => e.replace(/^(.{2})[^@]*(@.*)$/, '$1***$2');
const invalid = () => new AppError('INVALID_CREDENTIALS', 'Email or password is wrong.');

async function emailCode(email: string, userId: string | null, code: string, deps: IdentityDeps) {
  const mail = renderEmail('ADMIN_LOGIN', userId ? await languageOf(userId) : 'ar', { code, minutes: CHALLENGE_MINUTES });
  await deps.mailer.send({ to: email, kind: 'ADMIN_LOGIN', ...mail, code });
}

async function canOpenDashboard(userId: string, email: string) {
  if (env.adminEmails.includes(email)) return true;
  return (await accessOf(userId)).permissions.includes('admin:access');
}

/** Step 1: email + password. */
export async function startAdminLogin(input: { email: string; password: string }, ip: string | null, deps: IdentityDeps): Promise<AdminStep> {
  const email = input.email.toLowerCase();
  const isOwnerEmail = env.adminEmails.includes(email);
  const identity = await AuthIdentity.findOne({ provider: 'EMAIL', provider_user_id: email }).select('+password_hash');
  let userId: string | null = null;
  let pendingHash: string | null = null;

  if (identity?.password_hash) {
    const security = await securityRow(identity.user_id);
    assertNotLocked(security);
    if (!(await verifyPassword(input.password, identity.password_hash))) {
      await recordFailure(security);
      assertNotLocked(security);
      throw invalid();
    }
    const user = await User.findById(identity.user_id).lean();
    assertUsable(user);
    if (!(await canOpenDashboard(user._id, email))) throw new AppError('FORBIDDEN', 'This account cannot open the admin dashboard.');
    userId = user._id;
  } else if (isOwnerEmail) {
    // First sign-in: no password yet for the owner email.
    if (input.password.length < 10) {
      throw new AppError('VALIDATION_FAILED', 'Choose an admin password of at least 10 characters.', { field: 'password' });
    }
    const existing = await User.findOne({ email }).lean();
    if (existing) {
      assertUsable(existing);
      userId = existing._id;
    }
    pendingHash = await hashPassword(input.password);
  } else {
    await burnPasswordCheck(input.password);
    throw invalid();
  }

  // One code request per minute per email.
  const recent = await AdminLoginChallenge.findOne({ email, last_sent_at: { $gt: new Date(Date.now() - env.otpResendSeconds * 1000) } }).lean();
  if (recent) {
    throw new AppError('RATE_LIMITED', 'A code was just sent. Wait a moment before asking for another.', {
      details: { retryAfterSeconds: Math.ceil((recent.last_sent_at.getTime() + env.otpResendSeconds * 1000 - Date.now()) / 1000) },
    });
  }
  await AdminLoginChallenge.deleteMany({ email });
  const id = randomToken(32);
  const code = newCode();
  await AdminLoginChallenge.create({
    _id: id,
    email,
    user_id: userId,
    pending_password_hash: pendingHash,
    stage: 'EMAIL_CODE',
    code_hash: hashCode(id, code),
    ip_address: ip,
    expires_at: new Date(Date.now() + CHALLENGE_MINUTES * 60_000),
  });
  await emailCode(email, userId, code, deps);
  return { step: 'EMAIL_CODE', challengeToken: id, firstTimeSetup: !!pendingHash, emailHint: maskEmail(email), expiresInSeconds: CHALLENGE_MINUTES * 60 };
}

async function loadChallenge(token: string, stage: 'EMAIL_CODE' | 'TOTP') {
  const c = await AdminLoginChallenge.findById(token).select('+pending_password_hash');
  if (!c || c.stage !== stage || c.expires_at.getTime() <= Date.now()) {
    throw new AppError('INVALID_TOKEN', 'This sign-in has expired. Start again.', { details: { reason: 'CHALLENGE_EXPIRED' } });
  }
  if (c.attempts >= MAX_TRIES) {
    await c.deleteOne();
    throw new AppError('INVALID_TOKEN', 'Too many wrong codes. Start again.', { details: { reason: 'TOO_MANY_ATTEMPTS' } });
  }
  return c;
}

async function finish(userId: string, device: DeviceInfo): Promise<AdminStep> {
  return { step: 'DONE', tokens: await startSession(userId, device, 'ADMIN'), userId };
}

/** Step 2: the emailed code. Completes the first-time setup if needed. */
export async function verifyAdminEmailCode(token: string, code: string, device: DeviceInfo): Promise<AdminStep & { createdAccount?: boolean }> {
  const c = await loadChallenge(token, 'EMAIL_CODE');
  if (!safeEqual(c.code_hash, hashCode(c._id, code.trim()))) {
    c.attempts += 1;
    await c.save();
    throw new AppError('INVALID_TOKEN', 'That code is wrong.', { field: 'code' });
  }

  let userId = c.user_id;
  let createdAccount = false;
  if (c.pending_password_hash) {
    if (!userId) {
      const user = await createAccount({
        username: await freeUsername('mangawy_admin'),
        email: c.email,
        emailVerified: true,
        status: 'ACTIVE',
        displayName: 'Mangawy Admin',
        accountType: 'USER',
        identity: { provider: 'EMAIL', subject: c.email, email: c.email, passwordHash: c.pending_password_hash, verified: true },
      });
      userId = user._id;
      createdAccount = true;
    } else if (!(await AuthIdentity.exists({ user_id: userId, provider: 'EMAIL' }))) {
      await AuthIdentity.create({
        user_id: userId,
        provider: 'EMAIL',
        provider_user_id: c.email,
        email: c.email,
        password_hash: c.pending_password_hash,
        is_verified: true,
        verified_at: new Date(),
      });
      await UserSecurity.updateOne({ user_id: userId }, { $set: { last_password_changed_at: new Date() } });
    }
  }
  if (!userId) throw new AppError('INVALID_TOKEN', 'This sign-in has expired. Start again.');

  // The code proves the inbox: confirm the email, and make the owner email an admin.
  await User.updateOne({ _id: userId, email_verified: false }, { $set: { email_verified: true, email_verified_at: new Date(), account_status: 'ACTIVE' } });
  if (env.adminEmails.includes(c.email)) await assignRole(userId, 'ADMIN');

  const security = await securityRow(userId);
  if (security.two_factor_enabled) {
    const nextCode = randomToken(16);
    c.stage = 'TOTP';
    c.attempts = 0;
    c.code_hash = nextCode; // not used for TOTP; keeps the field filled
    c.pending_password_hash = null;
    c.user_id = userId;
    c.expires_at = new Date(Date.now() + 5 * 60_000);
    await c.save();
    return { step: 'TOTP', challengeToken: c._id, expiresInSeconds: 300, createdAccount };
  }
  await c.deleteOne();
  return { ...(await finish(userId, device)), createdAccount };
}

/** Step 3: authenticator code (or a recovery code). */
export async function verifyAdminTotp(token: string, code: string, device: DeviceInfo): Promise<AdminStep> {
  const c = await loadChallenge(token, 'TOTP');
  if (!c.user_id || !(await checkSecondFactor(c.user_id, code))) {
    c.attempts += 1;
    await c.save();
    throw new AppError('INVALID_TWO_FACTOR_CODE', 'That code is not right.', { field: 'code' });
  }
  const userId = c.user_id;
  await c.deleteOne();
  return finish(userId, device);
}

/** Sends a fresh emailed code for a sign-in in progress. */
export async function resendAdminCode(token: string, deps: IdentityDeps) {
  const c = await loadChallenge(token, 'EMAIL_CODE');
  if (Date.now() - c.last_sent_at.getTime() < env.otpResendSeconds * 1000) {
    throw new AppError('RATE_LIMITED', 'Wait a moment before asking for another code.', {
      details: { retryAfterSeconds: Math.ceil((c.last_sent_at.getTime() + env.otpResendSeconds * 1000 - Date.now()) / 1000) },
    });
  }
  const code = newCode();
  c.code_hash = hashCode(c._id, code);
  c.attempts = 0;
  c.last_sent_at = new Date();
  c.expires_at = new Date(Date.now() + CHALLENGE_MINUTES * 60_000);
  await c.save();
  await emailCode(c.email, c.user_id, code, deps);
  return { sent: true, expiresInSeconds: CHALLENGE_MINUTES * 60 };
}
