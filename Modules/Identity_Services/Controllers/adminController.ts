import type { Request, Response } from 'express';
import type { z } from 'zod';
import * as admin from '../Services/admin';
import { listAudit, audit } from '../Services/audit';
import { overviewStats, systemHealth, userSessions } from '../Services/adminStats';
import * as rbac from '../Services/rbac';
import * as ipAllowlist from '../Services/adminIpAllowlist';
import { env } from '../../../config/env';
import { permissionDto, roleDto } from '../Services/serializers';
import { auth, loadAccess } from '../Middleware/authenticate';
import type * as v from '../Validators/identity';

async function actorOf(req: Request): Promise<admin.Actor> {
  return { userId: auth(req).userId, permissions: (await loadAccess(req)).permissions };
}

export const adminController = {
  async ipAllowlist(req: Request, res: Response) {
    res.json({ items: await ipAllowlist.listRules(), yourIp: ipAllowlist.clientIp(req), switchedOff: env.adminIpAllowlistOff, network: ipAllowlist.networkInfo(req) });
  },

  async setIpAllowlist(req: Request, res: Response) {
    const { ips } = req.body as z.infer<typeof v.ipAllowlistBody>;
    const items = await ipAllowlist.replaceRules(ips, ipAllowlist.clientIp(req), auth(req).userId);
    await audit(req, { action: 'admin.ip_allowlist', details: { ips: items.map((i) => i.value) } });
    res.json({ items, yourIp: ipAllowlist.clientIp(req), switchedOff: env.adminIpAllowlistOff, network: ipAllowlist.networkInfo(req) });
  },

  async listUsers(req: Request, res: Response) {
    res.json(await admin.listUsers(res.locals.query as z.infer<typeof v.listUsersQuery>));
  },

  async getUser(req: Request, res: Response) {
    res.json(await admin.getUser(String(req.params.id)));
  },

  async setStatus(req: Request, res: Response) {
    const { status, reason } = req.body as z.infer<typeof v.statusBody>;
    const result = await admin.setStatus(await actorOf(req), String(req.params.id), status);
    await audit(req, { action: 'user.status', targetType: 'user', targetId: String(req.params.id), details: { status, reason: reason ?? null, username: result.user.username } });
    res.json(result);
  },

  async deleteUser(req: Request, res: Response) {
    const result = await admin.deleteUserForever(await actorOf(req), String(req.params.id));
    await audit(req, { action: 'user.deleted', targetType: 'user', targetId: String(req.params.id), details: { username: result.username, email: result.email, removed: result.removed } });
    res.json(result);
  },

  async signOutEverywhere(req: Request, res: Response) {
    const result = await admin.signOutEverywhere(await actorOf(req), String(req.params.id));
    await audit(req, { action: 'user.sessions_revoked', targetType: 'user', targetId: String(req.params.id), details: result });
    res.json(result);
  },

  async userSessions(req: Request, res: Response) {
    res.json({ items: await userSessions(String(req.params.id)) });
  },

  async stats(_req: Request, res: Response) {
    res.json(await overviewStats());
  },

  async health(_req: Request, res: Response) {
    res.json(await systemHealth());
  },

  async audit(_req: Request, res: Response) {
    res.json(await listAudit(res.locals.query as z.infer<typeof v.auditQuery>));
  },

  async grantRole(req: Request, res: Response) {
    const { role, expiresAt } = req.body as z.infer<typeof v.assignRoleBody>;
    const result = await admin.grantRole(await actorOf(req), String(req.params.id), role, expiresAt ? new Date(expiresAt) : null);
    await audit(req, { action: 'role.grant', targetType: 'user', targetId: String(req.params.id), details: { role, expiresAt: expiresAt ?? null } });
    res.json(result);
  },

  async revokeRole(req: Request, res: Response) {
    const result = await admin.revokeRole(await actorOf(req), String(req.params.id), String(req.params.role));
    await audit(req, { action: 'role.revoke', targetType: 'user', targetId: String(req.params.id), details: { role: String(req.params.role) } });
    res.json(result);
  },

  async roles(_req: Request, res: Response) {
    res.json({ items: (await rbac.listRoles()).map(roleDto) });
  },

  async permissions(_req: Request, res: Response) {
    res.json({ items: (await rbac.listPermissions()).map(permissionDto) });
  },

  async createRole(req: Request, res: Response) {
    const role = await rbac.createRole(req.body as z.infer<typeof v.createRoleBody>);
    await audit(req, { action: 'role.create', targetType: 'role', targetId: role._id, details: { name: role.name, permissions: (req.body as { permissions?: string[] }).permissions ?? [] } });
    res.status(201).json(roleDto((await rbac.listRoles()).find((r) => r._id === role._id) ?? role.toObject()));
  },

  async updateRole(req: Request, res: Response) {
    const role = await rbac.updateRole(String(req.params.id), req.body as z.infer<typeof v.updateRoleBody>);
    await audit(req, { action: 'role.update', targetType: 'role', targetId: role._id, details: { name: role.name, changes: req.body } });
    res.json(roleDto((await rbac.listRoles()).find((r) => r._id === role._id) ?? role.toObject()));
  },

  async deleteRole(req: Request, res: Response) {
    await rbac.deleteRole(String(req.params.id));
    await audit(req, { action: 'role.delete', targetType: 'role', targetId: String(req.params.id) });
    res.status(204).end();
  },
};
