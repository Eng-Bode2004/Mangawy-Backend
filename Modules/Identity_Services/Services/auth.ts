import { env } from '../../../config/env';
import { USABLE_STATUSES, type AccountStatus } from '../../../common/constants';
import { AppError, duplicateKeyField } from '../../../common/errors';
import { burnPasswordCheck, hashPassword, randomToken, verifyPassword } from '../../../common/crypto';
import type { Mailer } from '../../../infrastructure/email/mailer';
import { renderEmail } from '../../../infrastructure/email/templates';
import { AuthIdentity, User, UserPreferences, UserProfile, UserSecurity, UserSession, type UserDoc } from '../Models';
import type { DeviceInfo } from './devices';
import type { OAuthVerifier } from './oauth';
import { assignRole } from './rbac';
import { revokeAllSessions, startSession, type TokenPair } from './sessions';
import { signToken, verifyToken } from './tokens';
import { checkSecondFactor } from './twoFactor';
import { consumeCode, issueCode } from './otp';

export interface IdentityDeps {
  mailer: Mailer;
  oauth: OAuthVerifier;
}

/** Either signed in, or a second step (2FA code) is needed. */
export type SignInResult = { tokens: TokenPair; userId: string; isNewUser?: boolean } | { twoFactorRequired: true; challengeToken: string };

export type AccountType = 'USER' | 'MERCHANT' | 'CREATOR';

// ── Creating accounts ───────────────────────────────────────────────────

/** Removes a half-created account (used when a later step fails). */
async function purgeUser(userId: string) {
  await Promise.all([
    AuthIdentity.deleteMany({ user_id: userId }),
    UserProfile.deleteMany({ user_id: userId }),
    UserSecurity.deleteMany({ user_id: userId }),
    UserPreferences.deleteMany({ user_id: userId }),
    UserSession.deleteMany({ user_id: userId }),
  ]);
  await User.deleteOne({ _id: userId });
}

function conflictFrom(e: unknown): never {
  const field = duplicateKeyField(e);
  if (field === 'username') throw new AppError('CONFLICT', 'This username is taken.', { field: 'username' });
  if (field === 'email' || field === 'provider_user_id') throw new AppError('CONFLICT', 'This email already has an account.', { field: 'email' });
  throw e;
}

/** Creates the user and their profile, security, preferences and role rows. */
export async function createAccount(input: {
  username: string;
  email: string | null;
  emailVerified: boolean;
  status: AccountStatus;
  displayName: string;
  language?: string;
  accountType: AccountType;
  identity: { provider: 'EMAIL' | 'GOOGLE' | 'APPLE'; subject: string; email: string | null; passwordHash?: string; verified: boolean };
}) {
  const now = new Date();
  let user: UserDoc;
  try {
    user = (await User.create({
      username: input.username,
      ...(input.email ? { email: input.email } : {}),
      account_status: input.status,
      email_verified: input.emailVerified,
      email_verified_at: input.emailVerified ? now : null,
    })) as unknown as UserDoc;
  } catch (e) {
    conflictFrom(e);
  }
  try {
    await AuthIdentity.create({
      user_id: user._id,
      provider: input.identity.provider,
      provider_user_id: input.identity.subject,
      email: input.identity.email,
      password_hash: input.identity.passwordHash ?? null,
      is_verified: input.identity.verified,
      verified_at: input.identity.verified ? now : null,
      last_authenticated_at: now,
    });
    await UserProfile.create({ user_id: user._id, display_name: input.displayName.slice(0, 50) });
    await UserSecurity.create({ user_id: user._id, last_password_changed_at: input.identity.passwordHash ? now : null });
    await UserPreferences.create({ user_id: user._id, ...(input.language ? { language: input.language } : {}) });
    await assignRole(user._id, 'USER');
    if (input.accountType !== 'USER') await assignRole(user._id, input.accountType);
  } catch (e) {
    await purgeUser(user._id);
    conflictFrom(e);
  }
  return user;
}

/** The account's app language, for emails. */
export async function languageOf(userId: string) {
  return (await UserPreferences.findOne({ user_id: userId }, { language: 1 }).lean())?.language ?? 'ar';
}

/** Emails a 5-digit code (for the app) and a one-tap link (for the website). */
async function sendVerificationEmail(user: { _id: string; email?: string | null }, deps: IdentityDeps) {
  if (!user.email) return;
  const code = await issueCode(user._id, 'VERIFY_EMAIL');
  const token = await signToken('verify_email', user._id, { email: user.email });
  const link = `${env.appUrl}/verify-email?token=${encodeURIComponent(token)}`;
  const mail = renderEmail('VERIFY_EMAIL', await languageOf(user._id), { code, link, minutes: env.otpTtlMinutes });
  await deps.mailer.send({ to: user.email, kind: 'VERIFY_EMAIL', ...mail, code, link });
}

export async function register(
  input: { username: string; email: string; password: string; displayName?: string; accountType: AccountType; language?: string },
  device: DeviceInfo,
  deps: IdentityDeps,
) {
  const email = input.email.toLowerCase();
  if (await User.exists({ username: input.username })) throw new AppError('CONFLICT', 'This username is taken.', { field: 'username' });
  if ((await User.exists({ email })) || (await AuthIdentity.exists({ provider: 'EMAIL', provider_user_id: email }))) {
    throw new AppError('CONFLICT', 'This email already has an account.', { field: 'email' });
  }
  const user = await createAccount({
    username: input.username,
    email,
    emailVerified: false,
    status: 'PENDING',
    displayName: input.displayName ?? input.username,
    language: input.language,
    accountType: input.accountType,
    identity: { provider: 'EMAIL', subject: email, email, passwordHash: await hashPassword(input.password), verified: false },
  });
  try {
    await sendVerificationEmail(user, deps);
  } catch (e) {
    // The account exists either way; the person can ask for a new code.
    console.error('[identity] could not send the verification email', e);
  }
  return { userId: user._id, tokens: await startSession(user._id, device) };
}

// ── Signing in ──────────────────────────────────────────────────────────

export async function securityRow(userId: string) {
  return (await UserSecurity.findOne({ user_id: userId })) ?? (await UserSecurity.create({ user_id: userId }));
}

export function assertUsable(user: { account_status: string } | null): asserts user {
  if (!user) throw new AppError('INVALID_CREDENTIALS', 'Email or password is wrong.');
  if (!USABLE_STATUSES.includes(user.account_status as AccountStatus)) {
    throw new AppError('ACCOUNT_DISABLED', user.account_status === 'DELETED' ? 'This account was deleted.' : 'This account is suspended. Contact support.', {
      details: { status: user.account_status },
    });
  }
}

/** After the password (or provider) checks out: 2FA step or a new session. */
async function finishSignIn(userId: string, device: DeviceInfo, extra: { isNewUser?: boolean } = {}): Promise<SignInResult> {
  const security = await securityRow(userId);
  if (security.two_factor_enabled) {
    return { twoFactorRequired: true, challengeToken: await signToken('two_factor', userId) };
  }
  return { tokens: await startSession(userId, device), userId, ...extra };
}

export async function recordFailure(security: Awaited<ReturnType<typeof securityRow>>) {
  security.failed_login_attempts += 1;
  if (security.failed_login_attempts >= env.maxFailedLogins) {
    security.locked_until = new Date(Date.now() + env.lockMinutes * 60_000);
    security.failed_login_attempts = 0;
    security.last_security_event_at = new Date();
  }
  await security.save();
}

export function assertNotLocked(security: { locked_until?: Date | null }) {
  if (security.locked_until && security.locked_until.getTime() > Date.now()) {
    const retryAfterSeconds = Math.ceil((security.locked_until.getTime() - Date.now()) / 1000);
    throw new AppError('ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.', { details: { retryAfterSeconds } });
  }
}

export async function login(input: { email: string; password: string }, device: DeviceInfo): Promise<SignInResult> {
  const email = input.email.toLowerCase();
  const identity = await AuthIdentity.findOne({ provider: 'EMAIL', provider_user_id: email }).select('+password_hash');
  if (!identity?.password_hash) {
    await burnPasswordCheck(input.password);
    throw new AppError('INVALID_CREDENTIALS', 'Email or password is wrong.');
  }
  const security = await securityRow(identity.user_id);
  assertNotLocked(security);
  if (!(await verifyPassword(input.password, identity.password_hash))) {
    await recordFailure(security);
    assertNotLocked(security);
    throw new AppError('INVALID_CREDENTIALS', 'Email or password is wrong.');
  }
  const user = await User.findById(identity.user_id).lean();
  assertUsable(user);
  if (security.failed_login_attempts || security.locked_until) {
    security.failed_login_attempts = 0;
    security.locked_until = null;
    await security.save();
  }
  identity.last_authenticated_at = new Date();
  await identity.save();
  return finishSignIn(user._id, device);
}

/** Second step: a code from the authenticator app or a recovery code. */
export async function completeTwoFactor(challengeToken: string, code: string, device: DeviceInfo) {
  const { sub: userId } = await verifyToken('two_factor', challengeToken);
  const security = await securityRow(userId);
  assertNotLocked(security);
  if (!(await checkSecondFactor(userId, code))) {
    await recordFailure(security);
    assertNotLocked(security);
    throw new AppError('INVALID_TWO_FACTOR_CODE', 'That code is not right.', { field: 'code' });
  }
  const user = await User.findById(userId).lean();
  assertUsable(user);
  await UserSecurity.updateOne({ user_id: userId }, { $set: { failed_login_attempts: 0, locked_until: null } });
  return { tokens: await startSession(userId, device), userId };
}

/** Picks a free username from an email or name ("sara.k" → "sara.k", "sara.k4821"…). */
export async function freeUsername(seed: string) {
  let base = seed.toLowerCase().replace(/[^a-z0-9_.]/g, '').replace(/^\.+|\.+$/g, '').slice(0, 24);
  if (base.length < 3) base = `otaku${base}`;
  if (!(await User.exists({ username: base }))) return base;
  for (let i = 0; i < 20; i++) {
    const candidate = `${base}${Math.floor(1000 + Math.random() * 9000)}`;
    if (!(await User.exists({ username: candidate }))) return candidate;
  }
  return `otaku${randomToken(6).toLowerCase().replace(/[^a-z0-9]/g, '')}`;
}

/** Google / Apple sign-in. Creates the account on first use; links by verified email. */
export async function oauthSignIn(
  provider: 'GOOGLE' | 'APPLE',
  idToken: string,
  opts: { accountType: AccountType; language?: string },
  device: DeviceInfo,
  deps: IdentityDeps,
): Promise<SignInResult> {
  const ext = await deps.oauth.verify(provider, idToken);
  let identity = await AuthIdentity.findOne({ provider, provider_user_id: ext.subject });
  let userId: string;
  let isNewUser = false;

  if (identity) {
    userId = identity.user_id;
  } else {
    // Only trust the provider's email when the provider says it is verified.
    const existing = ext.email && ext.emailVerified ? await User.findOne({ email: ext.email }).lean() : null;
    if (existing) {
      userId = existing._id;
    } else {
      const emailFree = ext.email && ext.emailVerified && !(await User.exists({ email: ext.email }));
      const user = await createAccount({
        username: await freeUsername(ext.email?.split('@')[0] ?? ext.name ?? 'otaku'),
        email: emailFree ? ext.email : null,
        emailVerified: !!emailFree,
        status: 'ACTIVE',
        displayName: ext.name ?? ext.email?.split('@')[0] ?? 'Otaku',
        language: opts.language,
        accountType: opts.accountType,
        identity: { provider, subject: ext.subject, email: ext.email, verified: ext.emailVerified },
      });
      return finishSignIn(user._id, device, { isNewUser: true });
    }
    try {
      identity = await AuthIdentity.create({
        user_id: userId,
        provider,
        provider_user_id: ext.subject,
        email: ext.email,
        is_verified: ext.emailVerified,
        verified_at: ext.emailVerified ? new Date() : null,
      });
    } catch (e) {
      conflictFrom(e);
    }
  }
  const user = await User.findById(userId).lean();
  assertUsable(user);
  await AuthIdentity.updateOne({ _id: identity._id }, { $set: { last_authenticated_at: new Date() } });
  return finishSignIn(userId, device, { isNewUser });
}

// ── Email verification & password reset ────────────────────────────────

export async function verifyEmail(token: string) {
  const payload = await verifyToken<{ email: string }>('verify_email', token);
  const user = await User.findById(payload.sub);
  if (!user || user.email !== payload.email) throw new AppError('INVALID_TOKEN', 'This link is not valid any more.');
  return markEmailVerified(user);
}

async function markEmailVerified(user: InstanceType<typeof User>) {
  if (!user.email_verified) {
    user.email_verified = true;
    user.email_verified_at = new Date();
    if (user.account_status === 'PENDING') user.account_status = 'ACTIVE';
    await user.save();
    await AuthIdentity.updateOne({ user_id: user._id, provider: 'EMAIL' }, { $set: { is_verified: true, verified_at: new Date() } });
  }
  return user;
}

export async function resendVerification(userId: string, deps: IdentityDeps) {
  const user = await User.findById(userId).lean();
  if (!user?.email) throw new AppError('CONFLICT', 'This account has no email address.');
  if (user.email_verified) throw new AppError('CONFLICT', 'Your email is already confirmed.');
  await sendVerificationEmail(user, deps);
}

/** Always succeeds from the caller's view, so it can't reveal which emails exist. */
export async function forgotPassword(email: string, deps: IdentityDeps) {
  const identity = await AuthIdentity.findOne({ provider: 'EMAIL', provider_user_id: email.toLowerCase() }).lean();
  if (!identity) return;
  const user = await User.findById(identity.user_id).lean();
  if (!user || !USABLE_STATUSES.includes(user.account_status as AccountStatus)) return;
  let code: string;
  try {
    code = await issueCode(user._id, 'PASSWORD_RESET');
  } catch (e) {
    // A code was sent moments ago: stay silent so the answer looks the same for every email.
    if (e instanceof AppError && e.code === 'RATE_LIMITED') return;
    throw e;
  }
  const link = `${env.appUrl}/reset-password?token=${encodeURIComponent(await resetTokenFor(user._id))}`;
  const mail = renderEmail('PASSWORD_RESET', await languageOf(user._id), { code, link, minutes: env.otpTtlMinutes });
  await deps.mailer.send({ to: identity.email ?? email, kind: 'PASSWORD_RESET', ...mail, code, link });
}

/** Reset token: stops working once the password changes (one use). */
async function resetTokenFor(userId: string) {
  const security = await securityRow(userId);
  return signToken('password_reset', userId, { pwv: security.last_password_changed_at?.getTime() ?? 0 });
}

// ── One-time codes (the app's "enter the code" screens) ─────────────────

export type CodePurpose = 'VERIFY_EMAIL' | 'PASSWORD_RESET';

/** Sends a code to this email. Same answer whether or not the email has an account. */
export async function sendCode(email: string, purpose: CodePurpose, deps: IdentityDeps) {
  if (purpose === 'PASSWORD_RESET') return forgotPassword(email, deps);
  const user = await User.findOne({ email: email.toLowerCase() }).lean();
  if (!user || user.email_verified || !USABLE_STATUSES.includes(user.account_status as AccountStatus)) return;
  try {
    await sendVerificationEmail(user, deps);
  } catch (e) {
    if (e instanceof AppError && e.code === 'RATE_LIMITED') return;
    throw e;
  }
}

/**
 * Checks a code. VERIFY_EMAIL confirms the email; PASSWORD_RESET returns a
 * token for `resetPassword` (the app's "new password" screen).
 */
export async function verifyCode(email: string, code: string, purpose: CodePurpose) {
  const user = await User.findOne({ email: email.toLowerCase() });
  if (!user) throw new AppError('INVALID_TOKEN', 'That code is wrong or has expired.', { field: 'code' });
  await consumeCode(user._id, purpose, code);
  if (purpose === 'VERIFY_EMAIL') {
    await markEmailVerified(user);
    return { verified: true as const };
  }
  return { token: await resetTokenFor(user._id) };
}

export async function resetPassword(token: string, password: string, deps: IdentityDeps) {
  const payload = await verifyToken<{ pwv: number }>('password_reset', token);
  const security = await securityRow(payload.sub);
  // A reset link works once: changing the password changes `pwv`.
  if ((security.last_password_changed_at?.getTime() ?? 0) !== payload.pwv) throw new AppError('INVALID_TOKEN', 'This link was already used.');
  const identity = await AuthIdentity.findOne({ user_id: payload.sub, provider: 'EMAIL' });
  if (!identity) throw new AppError('INVALID_TOKEN', 'This link is not valid any more.');
  identity.password_hash = await hashPassword(password);
  await identity.save();
  const now = new Date();
  security.last_password_changed_at = now;
  security.last_security_event_at = now;
  security.failed_login_attempts = 0;
  security.locked_until = null;
  await security.save();
  await revokeAllSessions(payload.sub);
  if (identity.email) {
    await deps.mailer.send({ to: identity.email, kind: 'PASSWORD_CHANGED', ...renderEmail('PASSWORD_CHANGED', await languageOf(payload.sub)) });
  }
}
