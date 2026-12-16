import type { NextFunction, Request, Response } from 'express';
import { USABLE_STATUSES, type AccountStatus } from '../../../common/constants';
import { AppError } from '../../../common/errors';
import { User } from '../Models';
import { accessOf } from '../Services/rbac';
import { activeSession } from '../Services/sessions';
import { verifyToken } from '../Services/tokens';

export interface AuthContext {
  userId: string;
  sessionId: string;
  status: AccountStatus;
  emailVerified: boolean;
  /** ADMIN when signed in through the admin dashboard login. */
  sessionKind: 'APP' | 'ADMIN';
  /** Loaded on first use by `authorize`. */
  access?: { roles: string[]; permissions: string[] };
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

/**
 * Requires `Authorization: Bearer <access token>`. The session must still be
 * active (so signing out or a ban takes effect immediately) and the account usable.
 */
export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization ?? '';
  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) throw new AppError('UNAUTHENTICATED', 'Please sign in.');
  const payload = await verifyToken<{ sid: string }>('access', token);
  const session = await activeSession(payload.sid, payload.sub);
  if (!session) throw new AppError('UNAUTHENTICATED', 'Your session has ended. Please sign in again.');
  const user = await User.findById(payload.sub, { account_status: 1, email_verified: 1 }).lean();
  if (!user || !USABLE_STATUSES.includes(user.account_status as AccountStatus)) {
    throw new AppError('ACCOUNT_DISABLED', 'This account cannot be used.');
  }
  req.auth = {
    userId: payload.sub,
    sessionId: payload.sid,
    status: user.account_status as AccountStatus,
    emailVerified: !!user.email_verified,
    sessionKind: session.kind ?? 'APP',
  };
  next();
}

/** The signed-in context; only call after `authenticate`. */
export function auth(req: Request): AuthContext {
  if (!req.auth) throw new AppError('UNAUTHENTICATED', 'Please sign in.');
  return req.auth;
}

export async function loadAccess(req: Request) {
  const a = auth(req);
  a.access ??= await accessOf(a.userId);
  return a.access;
}
