import type { Request, Response } from 'express';
import type { z } from 'zod';
import * as authService from '../Services/auth';
import type { IdentityDeps, SignInResult } from '../Services/auth';
import { getMe } from '../Services/account';
import { describeDevice } from '../Services/devices';
import { refreshSession, revokeSession, type TokenPair } from '../Services/sessions';
import { auth } from '../Middleware/authenticate';
import type * as v from '../Validators/identity';

const deviceOf = (req: Request) => describeDevice(req.get('user-agent'), req.ip, typeof req.body?.deviceName === 'string' ? req.body.deviceName : undefined);

/** Tokens plus the account, so the apps can render right away. */
async function sessionResponse(tokens: TokenPair, userId: string, extra: Record<string, unknown> = {}) {
  return { tokenType: 'Bearer', ...tokens, me: await getMe(userId), ...extra };
}

async function sendSignIn(res: Response, result: SignInResult, status = 200) {
  if ('twoFactorRequired' in result) return res.status(200).json(result);
  return res.status(status).json(await sessionResponse(result.tokens, result.userId, result.isNewUser ? { isNewUser: true } : {}));
}

export function createAuthController(deps: IdentityDeps) {
  return {
    async register(req: Request, res: Response) {
      const body = req.body as z.infer<typeof v.registerBody>;
      const { userId, tokens } = await authService.register(body, deviceOf(req), deps);
      res.status(201).json(await sessionResponse(tokens, userId));
    },

    async login(req: Request, res: Response) {
      const body = req.body as z.infer<typeof v.loginBody>;
      await sendSignIn(res, await authService.login(body, deviceOf(req)));
    },

    async loginTwoFactor(req: Request, res: Response) {
      const body = req.body as z.infer<typeof v.twoFactorLoginBody>;
      await sendSignIn(res, await authService.completeTwoFactor(body.challengeToken, body.code, deviceOf(req)));
    },

    async oauth(req: Request, res: Response) {
      const provider = req.params.provider as 'GOOGLE' | 'APPLE';
      const body = req.body as z.infer<typeof v.oauthBody>;
      const result = await authService.oauthSignIn(provider, body.idToken, { accountType: body.accountType, language: body.language }, deviceOf(req), deps);
      await sendSignIn(res, result, 'isNewUser' in result && result.isNewUser ? 201 : 200);
    },

    async refresh(req: Request, res: Response) {
      const { refreshToken } = req.body as z.infer<typeof v.refreshBody>;
      const tokens = await refreshSession(refreshToken, deviceOf(req));
      res.json({ tokenType: 'Bearer', ...tokens });
    },

    async logout(req: Request, res: Response) {
      const a = auth(req);
      await revokeSession(a.sessionId, a.userId);
      res.status(204).end();
    },

    async verifyEmail(req: Request, res: Response) {
      const { token } = req.body as z.infer<typeof v.tokenBody>;
      const user = await authService.verifyEmail(token);
      res.json({ verified: true, accountStatus: user.account_status });
    },

    async resendVerification(req: Request, res: Response) {
      await authService.resendVerification(auth(req).userId, deps);
      res.status(202).json({ sent: true });
    },

    async forgotPassword(req: Request, res: Response) {
      const { email } = req.body as z.infer<typeof v.forgotBody>;
      await authService.forgotPassword(email, deps);
      // Same answer whether or not the email exists.
      res.status(202).json({ sent: true });
    },

    async sendCode(req: Request, res: Response) {
      const { email, purpose } = req.body as z.infer<typeof v.sendCodeBody>;
      await authService.sendCode(email, purpose, deps);
      // Same answer whether or not the email has an account.
      res.status(202).json({ sent: true });
    },

    async verifyCode(req: Request, res: Response) {
      const { email, code, purpose } = req.body as z.infer<typeof v.verifyCodeBody>;
      res.json(await authService.verifyCode(email, code, purpose));
    },

    async resetPassword(req: Request, res: Response) {
      const { token, password } = req.body as z.infer<typeof v.resetBody>;
      await authService.resetPassword(token, password, deps);
      res.json({ reset: true });
    },
  };
}
