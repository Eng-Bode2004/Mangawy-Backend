import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Secret, TOTP } from 'otpauth';
import { decrypt } from '../common/crypto';
import { AppError } from '../common/errors';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { initIdentity, type ExternalIdentity, type OAuthVerifier } from '../Modules/Identity_Services';
import { AuthIdentity, User, UserSecurity, UserSession } from '../Modules/Identity_Services/Models';
import { createApp } from '../server';
import { renderEmail } from '../infrastructure/email/templates';

process.env.DISABLE_RATE_LIMIT = '1';

/** Fake Google/Apple: tokens look like "fake:<sub>:<email>:<verified>". */
class FakeOAuth implements OAuthVerifier {
  async verify(provider: 'GOOGLE' | 'APPLE', idToken: string): Promise<ExternalIdentity> {
    const [kind, sub, email, verified] = idToken.split(':');
    if (kind !== 'fake' || !sub) throw new AppError('INVALID_TOKEN', 'bad token');
    return { provider, subject: sub, email: email || null, emailVerified: verified === 'yes', name: 'Oauth Person' };
  }
}

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const mailer = new MemoryMailer();

type Json = Record<string, any>;
async function api(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

const fakeToken = (sub: string, email = '', verified = true) => `fake:${sub}:${email}:${verified ? 'yes' : 'no'}:padding-to-twenty`;

async function register(username: string, extra: Json = {}) {
  const r = await api('POST', '/auth/register', { username, email: `${username}@example.com`, password: 'correct-horse-1', ...extra });
  expect(r.status).toBe(201);
  return r.body;
}

/** Admin dashboard sign-in: password, then emailed code, then (if on) authenticator code. */
async function adminLogin(email: string, password: string, totp?: () => Promise<string>) {
  const step1 = await api('POST', '/admin/auth/login', { email, password });
  expect(step1.body.step).toBe('EMAIL_CODE');
  const code = mailer.last('ADMIN_LOGIN')!.code!;
  const step2 = await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code });
  if (step2.body.step === 'TOTP') {
    const step3 = await api('POST', '/admin/auth/verify-2fa', { challengeToken: step2.body.challengeToken, code: await totp!() });
    return step3.body;
  }
  return step2.body;
}

async function totpCode(userId: string) {
  const s = await UserSecurity.findOne({ user_id: userId }).select('+two_factor_secret_encrypted').lean();
  return new TOTP({ secret: Secret.fromBase32(decrypt(s!.two_factor_secret_encrypted!)) }).generate();
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await connectMongo(mongo.getUri('mangawy_test'));
  await initIdentity();
  const app = createApp({ mailer, oauth: new FakeOAuth() });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
}, 120_000);

afterAll(async () => {
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
});

describe('sign-up and sign-in', () => {
  test('registers a user with every related row, and validates input', async () => {
    const r = await register('sara_k', { displayName: 'Sara' });
    expect(r.tokenType).toBe('Bearer');
    expect(r.refreshToken).toContain('.');
    expect(r.me.user.accountStatus).toBe('PENDING');
    expect(r.me.roles).toEqual(['USER']);
    expect(r.me.profile.displayName).toBe('Sara');
    expect(r.me.preferences.language).toBe('ar');
    expect(JSON.stringify(r)).not.toContain('password');
    const id = await AuthIdentity.findOne({ user_id: r.me.user.id }).select('+password_hash').lean();
    expect(id?.password_hash?.startsWith('$argon2id$')).toBe(true);

    const dupUser = await api('POST', '/auth/register', { username: 'SARA_K', email: 'other@example.com', password: 'correct-horse-1' });
    expect(dupUser.status).toBe(409);
    expect(dupUser.body.error.field).toBe('username');
    const dupEmail = await api('POST', '/auth/register', { username: 'sara2', email: 'Sara_K@Example.com', password: 'correct-horse-1' });
    expect(dupEmail.body.error.field).toBe('email');
    const bad = await api('POST', '/auth/register', { username: 'x', email: 'nope', password: '123' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('merchants get the MERCHANT role and its permission; admin is not self-service', async () => {
    const r = await register('shop_owner', { accountType: 'MERCHANT' });
    expect(r.me.roles).toEqual(['MERCHANT', 'USER']);
    expect(r.me.permissions).toContain('shops:create');
    // One user, many roles: both live in the user's own `roles` array.
    const doc = await User.findById(r.me.user.id).lean();
    expect(doc!.roles.map((g) => g.role_id)).toHaveLength(2);
    expect(doc!.roles[0]).toMatchObject({ assigned_by: null, expires_at: null });
    const admin = await api('POST', '/auth/register', { username: 'sneaky', email: 'sneaky@example.com', password: 'correct-horse-1', accountType: 'ADMIN' });
    expect(admin.status).toBe(400);
  });

  test('email verification activates the account', async () => {
    const r = await register('verify_me');
    const link = mailer.last('VERIFY_EMAIL')!.link!;
    const token = new URL(link).searchParams.get('token')!;
    expect((await api('POST', '/auth/verify-email', { token: 'garbage-token-123' })).status).toBe(401);
    const ok = await api('POST', '/auth/verify-email', { token });
    expect(ok.body).toEqual({ verified: true, accountStatus: 'ACTIVE' });
    const me = await api('GET', '/me', undefined, r.accessToken);
    expect(me.body.user.emailVerified).toBe(true);
    expect((await api('POST', '/auth/verify-email/resend', {}, r.accessToken)).status).toBe(409);
  });

  test('login, wrong password, and lockout after repeated failures', async () => {
    await register('lock_me');
    const good = await api('POST', '/auth/login', { email: 'LOCK_ME@example.com', password: 'correct-horse-1' });
    expect(good.status).toBe(200);
    expect(good.body.accessToken).toBeString();
    const unknown = await api('POST', '/auth/login', { email: 'nobody@example.com', password: 'x' });
    expect(unknown.body.error.code).toBe('INVALID_CREDENTIALS');
    for (let i = 0; i < 4; i++) {
      expect((await api('POST', '/auth/login', { email: 'lock_me@example.com', password: 'wrong' })).status).toBe(401);
    }
    const fifth = await api('POST', '/auth/login', { email: 'lock_me@example.com', password: 'wrong' });
    expect(fifth.status).toBe(423);
    expect(fifth.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
    // Even the right password waits until the lock ends.
    expect((await api('POST', '/auth/login', { email: 'lock_me@example.com', password: 'correct-horse-1' })).status).toBe(423);
  });
});

describe('one-time email codes (the app OTP screens)', () => {
  test('sign-up emails a 5-digit code that confirms the email once', async () => {
    const r = await register('code_verify', { language: 'ar' });
    const mail = mailer.last('VERIFY_EMAIL')!;
    expect(mail.to).toBe('code_verify@example.com');
    expect(mail.code).toMatch(/^\d{5}$/);
    expect(mail.html).toContain('dir="rtl"');
    expect(mail.html).toContain(mail.code!);
    expect(mail.text).toContain(mail.code!);

    const wrong = mail.code === '00000' ? '11111' : '00000';
    expect((await api('POST', '/auth/code/verify', { email: 'code_verify@example.com', code: wrong, purpose: 'verifyEmail' })).status).toBe(401);
    const ok = await api('POST', '/auth/code/verify', { email: 'code_verify@example.com', code: mail.code, purpose: 'verifyEmail' });
    expect(ok.body).toEqual({ verified: true });
    expect((await api('GET', '/me', undefined, r.accessToken)).body.user.accountStatus).toBe('ACTIVE');
    expect((await api('POST', '/auth/code/verify', { email: 'code_verify@example.com', code: mail.code, purpose: 'verifyEmail' })).status).toBe(401);
  });

  test('asking again too soon sends nothing, and unknown emails look the same', async () => {
    await register('code_cooldown');
    const before = mailer.sent.length;
    expect((await api('POST', '/auth/code/send', { email: 'code_cooldown@example.com', purpose: 'VERIFY_EMAIL' })).status).toBe(202);
    expect((await api('POST', '/auth/code/send', { email: 'nobody-here@example.com', purpose: 'VERIFY_EMAIL' })).status).toBe(202);
    expect(mailer.sent.length).toBe(before);
  });

  test('password reset by code: send, verify, then set a new password', async () => {
    await register('code_reset');
    expect((await api('POST', '/auth/code/send', { email: 'code_reset@example.com', purpose: 'resetPassword' })).status).toBe(202);
    const mail = mailer.last('PASSWORD_RESET')!;
    expect(mail.to).toBe('code_reset@example.com');
    const verified = await api('POST', '/auth/code/verify', { email: 'code_reset@example.com', code: mail.code, purpose: 'resetPassword' });
    expect(verified.body.token).toBeString();
    expect((await api('POST', '/auth/password/reset', { token: verified.body.token, password: 'from-a-code-9' })).status).toBe(200);
    expect((await api('POST', '/auth/login', { email: 'code_reset@example.com', password: 'from-a-code-9' })).status).toBe(200);
  });

  test('five wrong tries use up the code', async () => {
    await register('code_guess');
    const mail = mailer.last('VERIFY_EMAIL')!;
    const wrong = mail.code === '00000' ? '11111' : '00000';
    for (let i = 0; i < 5; i++) await api('POST', '/auth/code/verify', { email: 'code_guess@example.com', code: wrong, purpose: 'VERIFY_EMAIL' });
    const late = await api('POST', '/auth/code/verify', { email: 'code_guess@example.com', code: mail.code, purpose: 'VERIFY_EMAIL' });
    expect(late.status).toBe(401);
    expect(late.body.error.details.reason).toBe('TOO_MANY_ATTEMPTS');
  });

  test('emails are rendered in Arabic and English', () => {
    const en = renderEmail('PASSWORD_RESET', 'en', { code: '48213', link: 'https://example.com/r?t=1&x=<b>' });
    expect(en.subject).toBe('Reset your Mangawy password');
    expect(en.html).toContain('48213');
    expect(en.html).not.toContain('<b>');
    expect(renderEmail('VERIFY_EMAIL', 'fr').subject).toBe('Your Mangawy code');
    expect(renderEmail('VERIFY_EMAIL', 'ar').html).toContain('lang="ar"');
  });
});

describe('sessions', () => {
  test('refresh rotates the token; reusing an old one revokes the session', async () => {
    const r = await register('rotator');
    const first = await api('POST', '/auth/refresh', { refreshToken: r.refreshToken });
    expect(first.status).toBe(200);
    expect(first.body.refreshToken).not.toBe(r.refreshToken);
    // Used up more than a minute ago.
    await UserSession.updateOne({ _id: r.refreshToken.split('.')[0] }, { refresh_rotated_at: new Date(Date.now() - 61_000) });
    const reuse = await api('POST', '/auth/refresh', { refreshToken: r.refreshToken });
    expect(reuse.status).toBe(401);
    // The thief's reuse killed the session, so the new token is dead too.
    expect((await api('POST', '/auth/refresh', { refreshToken: first.body.refreshToken })).status).toBe(401);
    expect((await api('GET', '/me', undefined, first.body.accessToken)).status).toBe(401);
  });

  test('two tabs refreshing together, or a reload before the answer, stay signed in', async () => {
    const r = await register('two_tabs');
    const both = await Promise.all([1, 2, 3].map(() => api('POST', '/auth/refresh', { refreshToken: r.refreshToken })));
    expect(both.map((x) => x.status)).toEqual([200, 200, 200]);
    expect(new Set(both.map((x) => x.body.refreshToken)).size).toBe(1);
    const next = both[0]!.body.refreshToken;
    expect((await api('POST', '/auth/refresh', { refreshToken: r.refreshToken })).body.refreshToken).toBe(next);
    const later = await api('POST', '/auth/refresh', { refreshToken: next });
    expect(later.status).toBe(200);
    expect((await api('GET', '/me', undefined, later.body.accessToken)).status).toBe(200);
    // Two refreshes old is never accepted, however recent.
    expect((await api('POST', '/auth/refresh', { refreshToken: r.refreshToken })).status).toBe(401);
    expect((await api('GET', '/me', undefined, later.body.accessToken)).status).toBe(401);
  });

  test('lists devices, signs out one or all others, and logout ends the session', async () => {
    const a = await register('multi_device');
    const b = await api('POST', '/auth/login', { email: 'multi_device@example.com', password: 'correct-horse-1', deviceName: 'Living room TV' });
    const list = await api('GET', '/me/sessions', undefined, a.accessToken);
    expect(list.body.items).toHaveLength(2);
    expect(list.body.items.filter((s: Json) => s.current)).toHaveLength(1);
    expect(list.body.items.some((s: Json) => s.deviceName === 'Living room TV')).toBe(true);
    expect(list.body.items[0].deviceType).toBe('MOBILE');

    const others = await api('DELETE', '/me/sessions', undefined, a.accessToken);
    expect(others.body.signedOutDevices).toBe(1);
    expect((await api('GET', '/me', undefined, b.body.accessToken)).status).toBe(401);

    expect((await api('POST', '/auth/logout', undefined, a.accessToken)).status).toBe(204);
    expect((await api('GET', '/me', undefined, a.accessToken)).status).toBe(401);
  });
});

describe('profile and preferences', () => {
  test('updates profile, preferences and username; public profile respects visibility', async () => {
    const r = await register('otaku_one');
    const p = await api('PATCH', '/me/profile', { bio: 'Frieren fan', countryCode: 'eg', dateOfBirth: '2001-05-04', websiteUrl: 'https://example.com' }, r.accessToken);
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ bio: 'Frieren fan', countryCode: 'EG', dateOfBirth: '2001-05-04' });
    expect((await api('PATCH', '/me/profile', { websiteUrl: 'javascript:alert(1)' }, r.accessToken)).status).toBe(400);
    expect((await api('PATCH', '/me/profile', {}, r.accessToken)).status).toBe(400);

    const prefs = await api('PATCH', '/me/preferences', { theme: 'DARK', readingDirection: 'LTR', notificationPreferences: { marketing: true } }, r.accessToken);
    expect(prefs.body).toMatchObject({ theme: 'DARK', readingDirection: 'LTR' });
    expect(prefs.body.notificationPreferences).toMatchObject({ marketing: true, new_episodes: true });
    // The website's welcome tours: each is remembered once.
    expect(prefs.body.toursSeen).toEqual([]);
    for (const tourSeen of ['fan', 'fan', 'shop']) expect((await api('PATCH', '/me/preferences', { tourSeen }, r.accessToken)).status).toBe(200);
    expect((await api('GET', '/me', undefined, r.accessToken)).body.preferences).toMatchObject({ toursSeen: ['fan', 'shop'], theme: 'DARK' });
    expect((await api('PATCH', '/me/preferences', { tourSeen: 'other' }, r.accessToken)).status).toBe(400);
    expect((await api('PATCH', '/me/preferences', { timezone: 'Mars/Olympus' }, r.accessToken)).status).toBe(400);

    expect((await api('PATCH', '/me', { username: 'otaku_renamed' }, r.accessToken)).body.user.username).toBe('otaku_renamed');
    expect((await api('PATCH', '/me', { username: 'sara_k' }, r.accessToken)).status).toBe(409);

    const pub = await api('GET', '/users/otaku_renamed');
    expect(pub.body).toMatchObject({ username: 'otaku_renamed', bio: 'Frieren fan' });
    expect(pub.body.email).toBeUndefined();
    await api('PATCH', '/me/profile', { profileVisibility: 'PRIVATE' }, r.accessToken);
    expect((await api('GET', '/users/otaku_renamed')).status).toBe(404);
  });
});

describe('passwords', () => {
  test('change password signs out other devices; reset link works once', async () => {
    const a = await register('pw_user');
    const b = await api('POST', '/auth/login', { email: 'pw_user@example.com', password: 'correct-horse-1' });
    expect((await api('POST', '/me/security/password', { currentPassword: 'wrong', newPassword: 'new-password-2' }, a.accessToken)).status).toBe(401);
    const changed = await api('POST', '/me/security/password', { currentPassword: 'correct-horse-1', newPassword: 'new-password-2' }, a.accessToken);
    expect(changed.body.signedOutDevices).toBe(1);
    expect((await api('GET', '/me', undefined, b.body.accessToken)).status).toBe(401);
    expect((await api('GET', '/me', undefined, a.accessToken)).status).toBe(200);

    expect((await api('POST', '/auth/password/forgot', { email: 'ghost@example.com' })).status).toBe(202);
    await api('POST', '/auth/password/forgot', { email: 'pw_user@example.com' });
    const token = new URL(mailer.last('PASSWORD_RESET')!.link!).searchParams.get('token')!;
    expect((await api('POST', '/auth/password/reset', { token, password: 'third-password-3' })).status).toBe(200);
    expect((await api('POST', '/auth/password/reset', { token, password: 'fourth-password-4' })).status).toBe(401);
    expect((await api('GET', '/me', undefined, a.accessToken)).status).toBe(401);
    expect((await api('POST', '/auth/login', { email: 'pw_user@example.com', password: 'third-password-3' })).status).toBe(200);
  });
});

describe('two-factor sign-in', () => {
  test('setup, enable, login with a code or a one-time recovery code, disable', async () => {
    const r = await register('two_factor');
    const userId = r.me.user.id;
    const setup = await api('POST', '/me/security/2fa/totp/setup', {}, r.accessToken);
    expect(setup.body.otpauthUrl).toStartWith('otpauth://totp/Mangawy:');
    expect((await api('POST', '/me/security/2fa/totp/enable', { code: '000000' }, r.accessToken)).status).toBe(401);
    const enabled = await api('POST', '/me/security/2fa/totp/enable', { code: await totpCode(userId) }, r.accessToken);
    expect(enabled.body.recoveryCodes).toHaveLength(10);
    expect((await api('GET', '/me/security', undefined, r.accessToken)).body).toMatchObject({ twoFactorEnabled: true, recoveryCodesLeft: 10 });

    const step1 = await api('POST', '/auth/login', { email: 'two_factor@example.com', password: 'correct-horse-1' });
    expect(step1.body.twoFactorRequired).toBe(true);
    expect(step1.body.accessToken).toBeUndefined();
    const bad = await api('POST', '/auth/login/2fa', { challengeToken: step1.body.challengeToken, code: '123456' });
    expect(bad.status).toBe(401);
    const ok = await api('POST', '/auth/login/2fa', { challengeToken: step1.body.challengeToken, code: await totpCode(userId) });
    expect(ok.body.accessToken).toBeString();

    const recovery = enabled.body.recoveryCodes[0] as string;
    const again = await api('POST', '/auth/login', { email: 'two_factor@example.com', password: 'correct-horse-1' });
    expect((await api('POST', '/auth/login/2fa', { challengeToken: again.body.challengeToken, code: recovery })).status).toBe(200);
    expect((await api('POST', '/auth/login/2fa', { challengeToken: again.body.challengeToken, code: recovery })).status).toBe(401);

    expect((await api('POST', '/me/security/2fa/disable', { code: await totpCode(userId) }, ok.body.accessToken)).body.enabled).toBe(false);
    expect((await api('POST', '/auth/login', { email: 'two_factor@example.com', password: 'correct-horse-1' })).body.accessToken).toBeString();
  });
});

describe('Google / Apple', () => {
  test('creates an account, signs back in, and links by verified email only', async () => {
    const first = await api('POST', '/auth/oauth/google', { idToken: fakeToken('g-100', 'mira@gmail.com') });
    expect(first.status).toBe(201);
    expect(first.body.isNewUser).toBe(true);
    expect(first.body.me.user).toMatchObject({ email: 'mira@gmail.com', emailVerified: true, accountStatus: 'ACTIVE' });
    const again = await api('POST', '/auth/oauth/google', { idToken: fakeToken('g-100', 'mira@gmail.com') });
    expect(again.status).toBe(200);
    expect(again.body.me.user.id).toBe(first.body.me.user.id);

    const local = await register('linked_by_email');
    const linked = await api('POST', '/auth/oauth/apple', { idToken: fakeToken('a-200', 'linked_by_email@example.com') });
    expect(linked.body.me.user.id).toBe(local.me.user.id);

    // An unverified provider email must not take over an existing account.
    const sneaky = await api('POST', '/auth/oauth/google', { idToken: fakeToken('g-evil', 'sara_k@example.com', false) });
    expect(sneaky.status).toBe(201);
    expect(sneaky.body.me.user.email).toBeNull();
    // A second account without an email is fine: the sparse unique index skips missing emails.
    const noEmail = await api('POST', '/auth/oauth/apple', { idToken: fakeToken('a-no-email') });
    expect(noEmail.status).toBe(201);
    expect(noEmail.body.me.user.email).toBeNull();
    expect(await User.countDocuments({ email: { $exists: false } })).toBe(2);
    expect((await api('POST', '/auth/oauth/github', { idToken: fakeToken('x') })).status).toBe(400);
  });

  test('link and unlink sign-in methods, keeping at least one', async () => {
    const r = await api('POST', '/auth/oauth/apple', { idToken: fakeToken('a-solo', 'solo@icloud.com') });
    const token = r.body.accessToken as string;
    const list = await api('GET', '/me/identities', undefined, token);
    expect(list.body.items).toHaveLength(1);
    expect((await api('DELETE', `/me/identities/${list.body.items[0].id}`, undefined, token)).status).toBe(409);
    const g = await api('POST', '/me/identities/google', { idToken: fakeToken('g-solo', 'solo@gmail.com') }, token);
    expect(g.status).toBe(201);
    expect((await api('POST', '/me/identities/google', { idToken: fakeToken('g-100') }, token)).status).toBe(409);
    expect((await api('DELETE', `/me/identities/${g.body.id}`, undefined, token)).status).toBe(204);

    // OAuth-only accounts can add a password.
    expect((await api('GET', '/me/security', undefined, token)).body.hasPassword).toBe(false);
    expect((await api('POST', '/me/security/password', { newPassword: 'apple-user-pass' }, token)).status).toBe(200);
    expect((await api('POST', '/auth/login', { email: 'solo@icloud.com', password: 'apple-user-pass' })).status).toBe(200);
  });
});

describe('roles, permissions and admin', () => {
  let adminToken = '';
  let modToken = '';

  test('only admin-dashboard sessions with the permission reach admin routes', async () => {
    const plain = await register('plain_user');
    expect((await api('GET', '/admin/users', undefined, plain.accessToken)).status).toBe(403);
    expect((await api('GET', '/admin/users')).status).toBe(401);
    expect((await api('POST', '/admin/auth/login', { email: 'plain_user@example.com', password: 'correct-horse-1' })).status).toBe(403);

    const boss = await register('boss_admin');
    await initIdentity({ bootstrapAdminEmail: 'boss_admin@example.com' });
    // An app session is not enough, even for an admin.
    const appLogin = await api('POST', '/auth/login', { email: 'boss_admin@example.com', password: 'correct-horse-1' });
    expect(appLogin.body.me.roles).toContain('ADMIN');
    const appOnly = await api('GET', '/admin/users', undefined, appLogin.body.accessToken);
    expect(appOnly.body.error.details.reason).toBe('ADMIN_SESSION_REQUIRED');

    const login = await adminLogin('boss_admin@example.com', 'correct-horse-1');
    adminToken = login.accessToken;
    expect(boss.me.user.id).toBe(login.me.user.id);

    const users = await api('GET', '/admin/users?search=plain&limit=5', undefined, adminToken);
    expect(users.body.total).toBe(1);
    expect(users.body.items[0]).toMatchObject({ username: 'plain_user', roles: ['USER'] });
  });

  test('suspending signs the person out and blocks sign-in; reactivating restores it', async () => {
    const target = await register('rule_breaker');
    const id = target.me.user.id;
    const res = await api('PATCH', `/admin/users/${id}/status`, { status: 'SUSPENDED', reason: 'spam' }, adminToken);
    expect(res.body.signedOutDevices).toBe(1);
    expect((await api('GET', '/me', undefined, target.accessToken)).status).toBe(401);
    const login = await api('POST', '/auth/login', { email: 'rule_breaker@example.com', password: 'correct-horse-1' });
    expect(login.status).toBe(403);
    expect(login.body.error.code).toBe('ACCOUNT_DISABLED');
    await api('PATCH', `/admin/users/${id}/status`, { status: 'ACTIVE' }, adminToken);
    expect((await api('POST', '/auth/login', { email: 'rule_breaker@example.com', password: 'correct-horse-1' })).status).toBe(200);
  });

  test('moderators can act on users but not on admins; nobody on themselves', async () => {
    const mod = await register('the_mod');
    const grant = await api('POST', `/admin/users/${mod.me.user.id}/roles`, { role: 'moderator' }, adminToken);
    expect(grant.body.roles).toEqual(['MODERATOR', 'USER']);
    modToken = (await adminLogin('the_mod@example.com', 'correct-horse-1')).accessToken;
    const admin = await User.findOne({ username: 'boss_admin' }).lean();
    expect((await api('PATCH', `/admin/users/${admin!._id}/status`, { status: 'BANNED' }, modToken)).status).toBe(403);
    expect((await api('PATCH', `/admin/users/${mod.me.user.id}/status`, { status: 'BANNED' }, modToken)).status).toBe(403);
    expect((await api('POST', `/admin/users/${mod.me.user.id}/roles`, { role: 'ADMIN' }, modToken)).status).toBe(403);
    const user = await User.findOne({ username: 'plain_user' }).lean();
    expect((await api('PATCH', `/admin/users/${user!._id}/status`, { status: 'BANNED' }, modToken)).status).toBe(200);
  });

  test('custom roles, permissions, expiring assignments and protected built-ins', async () => {
    const perms = await api('GET', '/admin/permissions', undefined, adminToken);
    expect(perms.body.items.map((p: Json) => p.name)).toContain('shops:review');
    const created = await api('POST', '/admin/roles', { name: 'shop_reviewer', permissions: ['shops:review'] }, adminToken);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'SHOP_REVIEWER', permissions: ['shops:review'], isSystem: false });
    expect((await api('POST', '/admin/roles', { name: 'x', permissions: ['nope:nope'] }, adminToken)).status).toBe(400);

    const helper = await register('reviewer_temp');
    const past = new Date(Date.now() - 1000).toISOString();
    await api('POST', `/admin/users/${helper.me.user.id}/roles`, { role: 'SHOP_REVIEWER', expiresAt: past }, adminToken);
    expect((await api('GET', '/me', undefined, helper.accessToken)).body.permissions).not.toContain('shops:review');

    const roles = await api('GET', '/admin/roles', undefined, adminToken);
    const adminRole = roles.body.items.find((r: Json) => r.name === 'ADMIN');
    expect((await api('DELETE', `/admin/roles/${adminRole.id}`, undefined, adminToken)).status).toBe(409);
    expect((await api('PATCH', `/admin/roles/${adminRole.id}`, { name: 'OWNER' }, adminToken)).status).toBe(409);
    expect((await api('DELETE', `/admin/roles/${created.body.id}`, undefined, adminToken)).status).toBe(204);

    const boss = await User.findOne({ username: 'boss_admin' }).lean();
    const removeLast = await api('DELETE', `/admin/users/${boss!._id}/roles/ADMIN`, undefined, adminToken);
    expect(removeLast.status).toBe(409);
  });
});

describe('admin dashboard sign-in', () => {
  const OWNER = 'mangawyplatform@gmail.com';

  test('first sign-in with the owner email sets the password only after the emailed code', async () => {
    expect((await api('POST', '/admin/auth/login', { email: OWNER, password: 'short' })).status).toBe(400);
    const step1 = await api('POST', '/admin/auth/login', { email: OWNER, password: 'owner-admin-pass-1' });
    expect(step1.body).toMatchObject({ step: 'EMAIL_CODE', firstTimeSetup: true, emailHint: 'ma***@gmail.com' });
    const mail = mailer.last('ADMIN_LOGIN')!;
    expect(mail.to).toBe(OWNER);
    expect(mail.code).toMatch(/^\d{5}$/);
    // Nothing exists until the code is confirmed.
    expect(await User.exists({ email: OWNER })).toBeNull();
    // Asking again right away is refused.
    expect((await api('POST', '/admin/auth/login', { email: OWNER, password: 'owner-admin-pass-1' })).status).toBe(429);

    const wrong = mail.code === '00000' ? '11111' : '00000';
    expect((await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code: wrong })).status).toBe(401);
    const done = await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code: mail.code });
    expect(done.body.step).toBe('DONE');
    expect(done.body.me.roles).toContain('ADMIN');
    expect(done.body.me.user).toMatchObject({ email: OWNER, emailVerified: true, accountStatus: 'ACTIVE' });
    // The challenge is single-use.
    expect((await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code: mail.code })).status).toBe(401);

    const stats = await api('GET', '/admin/stats/overview', undefined, done.body.accessToken);
    expect(stats.body.users.total).toBeGreaterThan(5);
    expect(stats.body.signups).toHaveLength(30);
    expect(stats.body.users.dau).toBeGreaterThan(0);
    const health = await api('GET', '/admin/system/health', undefined, done.body.accessToken);
    expect(health.body.database.ok).toBe(true);
    expect(health.body.database.collections.users).toBeGreaterThan(0);

    // Second sign-in: the chosen password works, no setup this time.
    const again = await api('POST', '/admin/auth/login', { email: OWNER, password: 'owner-admin-pass-1' });
    expect(again.body.firstTimeSetup).toBe(false);
  });

  test('with 2FA on, the dashboard asks for the authenticator code after the emailed code', async () => {
    const r = await register('admin_2fa');
    await initIdentity({ bootstrapAdminEmail: 'admin_2fa@example.com' });
    const first = await adminLogin('admin_2fa@example.com', 'correct-horse-1');
    await api('POST', '/me/security/2fa/totp/setup', {}, first.accessToken);
    await api('POST', '/me/security/2fa/totp/enable', { code: await totpCode(r.me.user.id) }, first.accessToken);

    const step1 = await api('POST', '/admin/auth/login', { email: 'admin_2fa@example.com', password: 'correct-horse-1' });
    const step2 = await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code: mailer.last('ADMIN_LOGIN')!.code });
    expect(step2.body.step).toBe('TOTP');
    expect(step2.body.accessToken).toBeUndefined();
    expect((await api('POST', '/admin/auth/verify-2fa', { challengeToken: step2.body.challengeToken, code: '123456' })).status).toBe(401);
    const done = await api('POST', '/admin/auth/verify-2fa', { challengeToken: step2.body.challengeToken, code: await totpCode(r.me.user.id) });
    expect(done.body.step).toBe('DONE');

    const log = await api('GET', '/admin/audit?limit=100', undefined, done.body.accessToken);
    const actions = log.body.items.map((i: Json) => i.action);
    expect(actions).toContain('admin.login');
    expect(actions).toContain('security.2fa_enabled');
    expect(actions).toContain('user.status');
    expect(actions).toContain('admin.login_failed');
    const sessions = await api('GET', `/admin/users/${r.me.user.id}/sessions`, undefined, done.body.accessToken);
    expect(sessions.body.items.some((x: Json) => x.kind === 'ADMIN')).toBe(true);
  });
});

describe('deleting an account', () => {
  test('needs the password, signs out everywhere and blocks sign-in', async () => {
    const r = await register('leaving_user');
    expect((await api('DELETE', '/me', { password: 'wrong' }, r.accessToken)).status).toBe(401);
    expect((await api('DELETE', '/me', { password: 'correct-horse-1' }, r.accessToken)).status).toBe(204);
    expect((await api('GET', '/me', undefined, r.accessToken)).status).toBe(401);
    expect((await api('POST', '/auth/login', { email: 'leaving_user@example.com', password: 'correct-horse-1' })).status).toBe(403);
    const sessions = await UserSession.countDocuments({ user_id: r.me.user.id, status: 'ACTIVE' });
    expect(sessions).toBe(0);
  });
});
