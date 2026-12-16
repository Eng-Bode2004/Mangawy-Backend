import type { Request, Response } from 'express';
import type { z } from 'zod';
import { AppError } from '../../../common/errors';
import { getMe } from '../Services/account';
import * as adminAuth from '../Services/adminAuth';
import { audit } from '../Services/audit';
import type { IdentityDeps } from '../Services/auth';
import { describeDevice } from '../Services/devices';
import type * as v from '../Validators/identity';

const deviceOf = (req: Request) => describeDevice(req.get('user-agent'), req.ip, 'Admin dashboard');
const ipOf = (req: Request) => req.ip?.replace(/^::ffff:/, '') ?? null;

async function reply(req: Request, res: Response, result: adminAuth.AdminStep & { createdAccount?: boolean }) {
  if (result.step !== 'DONE') return res.json(result);
  await audit(req, { action: 'admin.login', actorId: result.userId, details: result.createdAccount ? { firstTimeSetup: true } : {} });
  res.json({ step: 'DONE', tokenType: 'Bearer', ...result.tokens, me: await getMe(result.userId) });
}

export function createAdminAuthController(deps: IdentityDeps) {
  return {
    async login(req: Request, res: Response) {
      const body = req.body as z.infer<typeof v.adminLoginBody>;
      try {
        res.json(await adminAuth.startAdminLogin(body, ipOf(req), deps));
      } catch (e) {
        if (e instanceof AppError && ['INVALID_CREDENTIALS', 'FORBIDDEN', 'ACCOUNT_LOCKED'].includes(e.code)) {
          await audit(req, { action: 'admin.login_failed', actorId: null, details: { email: body.email.replace(/^(.{2})[^@]*(@.*)$/, '$1***$2'), reason: e.code } });
        }
        throw e;
      }
    },

    async verifyCode(req: Request, res: Response) {
      const { challengeToken, code } = req.body as z.infer<typeof v.adminCodeBody>;
      await reply(req, res, await adminAuth.verifyAdminEmailCode(challengeToken, code, deviceOf(req)));
    },

    async verifyTwoFactor(req: Request, res: Response) {
      const { challengeToken, code } = req.body as z.infer<typeof v.adminCodeBody>;
      await reply(req, res, await adminAuth.verifyAdminTotp(challengeToken, code, deviceOf(req)));
    },

    async resend(req: Request, res: Response) {
      const { challengeToken } = req.body as z.infer<typeof v.adminResendBody>;
      res.json(await adminAuth.resendAdminCode(challengeToken, deps));
    },
  };
}
