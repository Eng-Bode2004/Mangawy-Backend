import { Router } from 'express';
import { createAuthController } from '../Controllers/authController';
import { createAdminAuthController } from '../Controllers/adminAuthController';
import { adminController } from '../Controllers/adminController';
import { createMeController, publicController } from '../Controllers/meController';
import { authenticate } from '../Middleware/authenticate';
import { authorize, requireAdminSession, requireAllowedAdminIp } from '../Middleware/authorize';
import { clientIp } from '../Services/adminIpAllowlist';
import { byIpAndEmail, rateLimit } from '../Middleware/rateLimit';
import { validate } from '../Middleware/validate';
import type { IdentityDeps } from '../Services/auth';
import * as v from '../Validators/identity';

const MIN = 60_000;

/** /auth: sign-up, sign-in, tokens, email verification, password reset. */
function authRoutes(deps: IdentityDeps) {
  const c = createAuthController(deps);
  const r = Router();
  const signInLimit = rateLimit({ name: 'signin', windowMs: 15 * MIN, max: 20, keyBy: byIpAndEmail });
  const emailLimit = rateLimit({ name: 'email', windowMs: 60 * MIN, max: 5, keyBy: byIpAndEmail });

  r.post('/register', rateLimit({ name: 'register', windowMs: 60 * MIN, max: 10 }), validate({ body: v.registerBody }), c.register);
  r.post('/login', signInLimit, validate({ body: v.loginBody }), c.login);
  r.post('/login/2fa', signInLimit, validate({ body: v.twoFactorLoginBody }), c.loginTwoFactor);
  r.post('/oauth/:provider', signInLimit, validate({ params: v.providerParams, body: v.oauthBody }), c.oauth);
  r.post('/refresh', rateLimit({ name: 'refresh', windowMs: MIN, max: 30 }), validate({ body: v.refreshBody }), c.refresh);
  r.post('/logout', authenticate, c.logout);
  r.post('/verify-email', validate({ body: v.tokenBody }), c.verifyEmail);
  r.post('/verify-email/resend', authenticate, emailLimit, c.resendVerification);
  r.post('/password/forgot', emailLimit, validate({ body: v.forgotBody }), c.forgotPassword);
  r.post('/code/send', emailLimit, validate({ body: v.sendCodeBody }), c.sendCode);
  r.post('/code/verify', signInLimit, validate({ body: v.verifyCodeBody }), c.verifyCode);
  r.post('/password/reset', signInLimit, validate({ body: v.resetBody }), c.resetPassword);
  return r;
}

/** /me: the signed-in account. */
function meRoutes(deps: IdentityDeps) {
  const c = createMeController(deps);
  const r = Router();
  r.use(authenticate);

  r.get('/', c.me);
  r.patch('/', validate({ body: v.updateAccountBody }), c.updateAccount);
  r.delete('/', validate({ body: v.deleteAccountBody }), c.deleteAccount);

  r.patch('/profile', validate({ body: v.updateProfileBody }), c.updateProfile);
  r.patch('/preferences', validate({ body: v.updatePreferencesBody }), c.updatePreferences);

  r.get('/sessions', c.sessions);
  r.delete('/sessions', c.revokeOtherSessions);
  r.delete('/sessions/:id', validate({ params: v.idParams }), c.revokeSession);

  r.get('/security', c.security);
  r.post('/security/password', validate({ body: v.changePasswordBody }), c.changePassword);
  r.post('/security/2fa/totp/setup', c.totpSetup);
  r.post('/security/2fa/totp/enable', validate({ body: v.codeBody }), c.totpEnable);
  r.post('/security/2fa/disable', validate({ body: v.codeBody }), c.twoFactorDisable);
  r.post('/security/2fa/recovery-codes', validate({ body: v.codeBody }), c.recoveryCodes);

  r.get('/identities', c.identities);
  r.post('/identities/:provider', validate({ params: v.providerParams, body: v.linkBody }), c.linkIdentity);
  r.delete('/identities/:id', validate({ params: v.idParams }), c.unlinkIdentity);
  return r;
}

/** /admin/auth: dashboard sign-in (password → emailed code → authenticator code). */
function adminAuthRoutes(deps: IdentityDeps) {
  const c = createAdminAuthController(deps);
  const r = Router();
  const limit = rateLimit({ name: 'admin-signin', windowMs: 15 * MIN, max: 15, keyBy: byIpAndEmail });
  const codeLimit = rateLimit({ name: 'admin-code', windowMs: 15 * MIN, max: 20 });
  r.use(requireAllowedAdminIp);
  // The dashboard asks this before showing anything: 200 here, 403 ADMIN_IP_NOT_ALLOWED from the line above.
  r.get('/access', (req, res) => res.json({ allowed: true, ip: clientIp(req) }));
  r.post('/login', limit, validate({ body: v.adminLoginBody }), c.login);
  r.post('/verify-code', codeLimit, validate({ body: v.adminCodeBody }), c.verifyCode);
  r.post('/verify-2fa', codeLimit, validate({ body: v.adminCodeBody }), c.verifyTwoFactor);
  r.post('/resend', codeLimit, validate({ body: v.adminResendBody }), c.resend);
  return r;
}

/** /admin: the dashboard API. Needs an admin-dashboard session and the admin:access permission. */
function adminRoutes() {
  const c = adminController;
  const r = Router();
  r.use(authenticate, requireAdminSession, authorize('admin:access'));

  r.get('/stats/overview', c.stats);
  r.get('/system/health', c.health);
  r.get('/audit', authorize('users:read'), validate({ query: v.auditQuery }), c.audit);
  r.get('/users/:id/sessions', authorize('users:read'), validate({ params: v.idParams }), c.userSessions);

  r.get('/users', authorize('users:read'), validate({ query: v.listUsersQuery }), c.listUsers);
  r.get('/users/:id', authorize('users:read'), validate({ params: v.idParams }), c.getUser);
  r.patch('/users/:id/status', authorize('users:update_status'), validate({ params: v.idParams, body: v.statusBody }), c.setStatus);
  r.delete('/users/:id', authorize('users:update_status'), validate({ params: v.idParams }), c.deleteUser);
  r.post('/users/:id/sessions/revoke', authorize('sessions:revoke_any'), validate({ params: v.idParams }), c.signOutEverywhere);
  r.post('/users/:id/roles', authorize('roles:assign'), validate({ params: v.idParams, body: v.assignRoleBody }), c.grantRole);
  r.delete('/users/:id/roles/:role', authorize('roles:assign'), validate({ params: v.roleParams }), c.revokeRole);

  r.get('/roles', authorize('roles:read'), c.roles);
  r.post('/roles', authorize('roles:manage'), validate({ body: v.createRoleBody }), c.createRole);
  r.patch('/roles/:id', authorize('roles:manage'), validate({ params: v.idParams, body: v.updateRoleBody }), c.updateRole);
  r.delete('/roles/:id', authorize('roles:manage'), validate({ params: v.idParams }), c.deleteRole);
  r.get('/permissions', authorize('roles:read'), c.permissions);

  // Admin IP allow-list (empty = any IP). Only full admins may change it.
  r.get('/security/ip-allowlist', c.ipAllowlist);
  r.put('/security/ip-allowlist', authorize('roles:manage'), validate({ body: v.ipAllowlistBody }), c.setIpAllowlist);
  return r;
}

/** Everything the Identity module serves, mounted under /api/v1. */
export function identityRouter(deps: IdentityDeps) {
  const r = Router();
  r.use('/auth', authRoutes(deps));
  r.use('/me', meRoutes(deps));
  r.get('/users/:username', validate({ params: v.usernameParams }), publicController.profile);
  r.use('/admin/auth', adminAuthRoutes(deps));
  r.use('/admin', adminRoutes());
  return r;
}
