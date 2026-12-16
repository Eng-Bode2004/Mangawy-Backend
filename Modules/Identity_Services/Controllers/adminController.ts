import type { Request, Response } from 'express';
import type { z } from 'zod';
import * as admin from '../Services/admin';
import * as rbac from '../Services/rbac';
import { permissionDto, roleDto } from '../Services/serializers';
import { auth, loadAccess } from '../Middleware/authenticate';
import type * as v from '../Validators/identity';

async function actorOf(req: Request): Promise<admin.Actor> {
  return { userId: auth(req).userId, permissions: (await loadAccess(req)).permissions };
}

export const adminController = {
  async listUsers(req: Request, res: Response) {
    res.json(await admin.listUsers(res.locals.query as z.infer<typeof v.listUsersQuery>));
  },

  async getUser(req: Request, res: Response) {
    res.json(await admin.getUser(String(req.params.id)));
  },

  async setStatus(req: Request, res: Response) {
    const { status } = req.body as z.infer<typeof v.statusBody>;
    res.json(await admin.setStatus(await actorOf(req), String(req.params.id), status));
  },

  async signOutEverywhere(req: Request, res: Response) {
    res.json(await admin.signOutEverywhere(await actorOf(req), String(req.params.id)));
  },

  async grantRole(req: Request, res: Response) {
    const { role, expiresAt } = req.body as z.infer<typeof v.assignRoleBody>;
    res.json(await admin.grantRole(await actorOf(req), String(req.params.id), role, expiresAt ? new Date(expiresAt) : null));
  },

  async revokeRole(req: Request, res: Response) {
    res.json(await admin.revokeRole(await actorOf(req), String(req.params.id), String(req.params.role)));
  },

  async roles(_req: Request, res: Response) {
    res.json({ items: (await rbac.listRoles()).map(roleDto) });
  },

  async permissions(_req: Request, res: Response) {
    res.json({ items: (await rbac.listPermissions()).map(permissionDto) });
  },

  async createRole(req: Request, res: Response) {
    const role = await rbac.createRole(req.body as z.infer<typeof v.createRoleBody>);
    res.status(201).json(roleDto((await rbac.listRoles()).find((r) => r._id === role._id) ?? role.toObject()));
  },

  async updateRole(req: Request, res: Response) {
    const role = await rbac.updateRole(String(req.params.id), req.body as z.infer<typeof v.updateRoleBody>);
    res.json(roleDto((await rbac.listRoles()).find((r) => r._id === role._id) ?? role.toObject()));
  },

  async deleteRole(req: Request, res: Response) {
    await rbac.deleteRole(String(req.params.id));
    res.status(204).end();
  },
};
