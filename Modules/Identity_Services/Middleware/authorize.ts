import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../../common/errors';
import type { PermissionName } from '../Services/permissions';
import { auth, loadAccess } from './authenticate';

/** Allows the request only if the account's roles grant every listed permission. */
export const authorize =
  (...permissions: PermissionName[]) =>
  async (req: Request, _res: Response, next: NextFunction) => {
    const access = await loadAccess(req);
    const missing = permissions.filter((p) => !access.permissions.includes(p));
    if (missing.length) throw new AppError('FORBIDDEN', 'You are not allowed to do this.', { details: { missing } });
    next();
  };

/** Allows the request only for accounts holding one of these roles. */
export const requireRole =
  (...roles: string[]) =>
  async (req: Request, _res: Response, next: NextFunction) => {
    const access = await loadAccess(req);
    if (!roles.some((r) => access.roles.includes(r))) throw new AppError('FORBIDDEN', 'You are not allowed to do this.');
    next();
  };

/** Admin routes: only sessions opened by the admin login (password + emailed code [+ 2FA]). */
export function requireAdminSession(req: Request, _res: Response, next: NextFunction) {
  if (auth(req).sessionKind !== 'ADMIN') {
    throw new AppError('FORBIDDEN', 'Sign in through the admin dashboard to do this.', { details: { reason: 'ADMIN_SESSION_REQUIRED' } });
  }
  next();
}

/** For actions that need a confirmed email address. */
export function requireVerifiedEmail(req: Request, _res: Response, next: NextFunction) {
  if (!auth(req).emailVerified) throw new AppError('FORBIDDEN', 'Confirm your email address first.', { details: { reason: 'EMAIL_NOT_VERIFIED' } });
  next();
}
