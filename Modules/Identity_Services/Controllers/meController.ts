import type { Request, Response } from 'express';
import type { z } from 'zod';
import * as account from '../Services/account';
import type { IdentityDeps } from '../Services/auth';
import { sessionDto } from '../Services/serializers';
import { listSessions, revokeAllSessions, revokeSession } from '../Services/sessions';
import * as twoFactor from '../Services/twoFactor';
import { auth } from '../Middleware/authenticate';
import { User } from '../Models';
import { audit } from '../Services/audit';
import type * as v from '../Validators/identity';

export function createMeController(deps: IdentityDeps) {
  return {
    async me(req: Request, res: Response) {
      res.json(await account.getMe(auth(req).userId));
    },

    async updateAccount(req: Request, res: Response) {
      const { username } = req.body as z.infer<typeof v.updateAccountBody>;
      await account.changeUsername(auth(req).userId, username);
      res.json(await account.getMe(auth(req).userId));
    },

    async deleteAccount(req: Request, res: Response) {
      const { password } = req.body as z.infer<typeof v.deleteAccountBody>;
      await account.deleteAccount(auth(req).userId, password);
      res.status(204).end();
    },

    async updateProfile(req: Request, res: Response) {
      res.json(await account.updateProfile(auth(req).userId, req.body as account.ProfilePatch));
    },

    async updatePreferences(req: Request, res: Response) {
      res.json(await account.updatePreferences(auth(req).userId, req.body as account.PreferencesPatch));
    },

    // Sessions
    async sessions(req: Request, res: Response) {
      const a = auth(req);
      res.json({ items: (await listSessions(a.userId)).map((s) => sessionDto(s, a.sessionId)) });
    },

    async revokeSession(req: Request, res: Response) {
      const a = auth(req);
      await revokeSession(String(req.params.id), a.userId);
      res.status(204).end();
    },

    async revokeOtherSessions(req: Request, res: Response) {
      const a = auth(req);
      res.json({ signedOutDevices: await revokeAllSessions(a.userId, a.sessionId) });
    },

    // Security
    async security(req: Request, res: Response) {
      res.json(await account.getSecurity(auth(req).userId));
    },

    async changePassword(req: Request, res: Response) {
      const a = auth(req);
      res.json(await account.changePassword(a.userId, a.sessionId, req.body as z.infer<typeof v.changePasswordBody>, deps));
    },

    async totpSetup(req: Request, res: Response) {
      const a = auth(req);
      const user = await User.findById(a.userId, { username: 1, email: 1 }).lean();
      res.json(await twoFactor.startTotpSetup(a.userId, user?.email ?? user?.username ?? 'account'));
    },

    async totpEnable(req: Request, res: Response) {
      const { code } = req.body as z.infer<typeof v.codeBody>;
      const recoveryCodes = await twoFactor.enableTotp(auth(req).userId, code);
      if (auth(req).sessionKind === 'ADMIN') await audit(req, { action: 'security.2fa_enabled', targetType: 'user', targetId: auth(req).userId });
      res.json({ enabled: true, recoveryCodes });
    },

    async twoFactorDisable(req: Request, res: Response) {
      const { code } = req.body as z.infer<typeof v.codeBody>;
      await twoFactor.disableTwoFactor(auth(req).userId, code);
      if (auth(req).sessionKind === 'ADMIN') await audit(req, { action: 'security.2fa_disabled', targetType: 'user', targetId: auth(req).userId });
      res.json({ enabled: false });
    },

    async recoveryCodes(req: Request, res: Response) {
      const { code } = req.body as z.infer<typeof v.codeBody>;
      res.json({ recoveryCodes: await twoFactor.regenerateRecoveryCodes(auth(req).userId, code) });
    },

    // Linked sign-in methods
    async identities(req: Request, res: Response) {
      res.json({ items: await account.listIdentities(auth(req).userId) });
    },

    async linkIdentity(req: Request, res: Response) {
      const { idToken } = req.body as z.infer<typeof v.linkBody>;
      res.status(201).json(await account.linkIdentity(auth(req).userId, req.params.provider as 'GOOGLE' | 'APPLE', idToken, deps));
    },

    async unlinkIdentity(req: Request, res: Response) {
      await account.unlinkIdentity(auth(req).userId, String(req.params.id));
      res.status(204).end();
    },
  };
}

export const publicController = {
  async profile(req: Request, res: Response) {
    res.json(await account.publicProfile(String(req.params.username)));
  },
};
