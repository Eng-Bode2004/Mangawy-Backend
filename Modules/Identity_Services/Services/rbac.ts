import { SYSTEM_ROLES, type SystemRole } from '../../../common/constants';
import { AppError, notFound } from '../../../common/errors';
import { Permission, Role, RolePermission, User } from '../Models';
import { PERMISSIONS, ROLE_GRANTS } from './permissions';

/**
 * Creates the permission catalogue and the built-in roles if missing. Safe to
 * run on every start. Permissions added in a later release are given to the
 * built-in roles that should have them; ADMIN always holds every permission.
 */
export async function seedRolesAndPermissions() {
  const added = new Set<string>();
  for (const [name, description] of Object.entries(PERMISSIONS)) {
    const [resource, action] = name.split(':') as [string, string];
    const res = await Permission.updateOne({ name }, { $setOnInsert: { name, resource, action, description } }, { upsert: true });
    if (res.upsertedCount) added.add(name);
  }
  const perms = await Permission.find({}, { _id: 1, name: 1 }).lean();
  const idOf = new Map(perms.map((p) => [p.name, p._id]));
  const grant = async (roleId: string, permName: string) => {
    const pid = idOf.get(permName);
    if (pid) await RolePermission.updateOne({ role_id: roleId, permission_id: pid }, { $setOnInsert: { role_id: roleId, permission_id: pid } }, { upsert: true });
  };
  for (const name of SYSTEM_ROLES) {
    const plan = ROLE_GRANTS[name];
    const role = await Role.findOneAndUpdate(
      { name },
      { $setOnInsert: { name, description: plan.description, is_system: true, is_active: true } },
      { upsert: true, returnDocument: 'after' },
    );
    const fresh = (await RolePermission.countDocuments({ role_id: role._id })) === 0;
    // A fresh role gets its full grant; an existing one only the newly added
    // permissions (admins may have changed its grants since).
    for (const p of plan.permissions) if (fresh || added.has(p) || name === 'ADMIN') await grant(role._id, p);
  }
}

export async function roleByName(name: string) {
  const role = await Role.findOne({ name: name.toUpperCase() });
  if (!role) throw notFound('Role');
  return role;
}

/** A role grant still counts until its expiry date (if it has one). */
const activeGrant = (now: Date) => ({ $or: [{ expires_at: null }, { expires_at: { $gt: now } }] });

/** Active, unexpired roles of a user (from the user's `roles` array). */
export async function rolesOf(userId: string, now = new Date()) {
  const user = await User.findById(userId, { roles: 1 }).lean();
  const ids = (user?.roles ?? []).filter((g) => !g.expires_at || g.expires_at > now).map((g) => g.role_id);
  if (!ids.length) return [];
  return Role.find({ _id: { $in: ids }, is_active: true }).lean();
}

/** Role names and the union of their permissions. */
export async function accessOf(userId: string, now = new Date()) {
  const roles = await rolesOf(userId, now);
  const links = await RolePermission.find({ role_id: { $in: roles.map((r) => r._id) } }).lean();
  const perms = links.length ? await Permission.find({ _id: { $in: links.map((l) => l.permission_id) } }, { name: 1 }).lean() : [];
  return {
    roles: roles.map((r) => r.name).sort(),
    permissions: [...new Set(perms.map((p) => p.name))].sort(),
  };
}

export async function assignRole(userId: string, roleName: string, opts: { assignedBy?: string | null; expiresAt?: Date | null } = {}) {
  const role = await roleByName(roleName);
  if (!role.is_active) throw new AppError('CONFLICT', 'This role is turned off.');
  const grant = { role_id: role._id, assigned_by: opts.assignedBy ?? null, assigned_at: new Date(), expires_at: opts.expiresAt ?? null };
  // Already has the role: refresh it. Otherwise add it to the user's roles.
  const updated = await User.updateOne({ _id: userId, 'roles.role_id': role._id }, { $set: { 'roles.$': grant } });
  if (!updated.matchedCount) {
    const added = await User.updateOne({ _id: userId, 'roles.role_id': { $ne: role._id } }, { $push: { roles: grant } });
    if (!added.matchedCount && !(await User.exists({ _id: userId }))) throw notFound('Account');
  }
  return role;
}

export async function removeRole(userId: string, roleName: string) {
  const role = await roleByName(roleName);
  if (role.name === 'ADMIN') {
    const admins = await User.countDocuments({ roles: { $elemMatch: { role_id: role._id, ...activeGrant(new Date()) } } });
    const isAdmin = await User.exists({ _id: userId, 'roles.role_id': role._id });
    if (isAdmin && admins <= 1) throw new AppError('CONFLICT', 'Mangawy needs at least one admin.');
  }
  const res = await User.updateOne({ _id: userId }, { $pull: { roles: { role_id: role._id } } });
  if (!res.modifiedCount) throw notFound('Role assignment');
}

// ── Role administration ─────────────────────────────────────────────────

export async function listRoles() {
  const roles = await Role.find().sort({ is_system: -1, name: 1 }).lean();
  const links = await RolePermission.find({ role_id: { $in: roles.map((r) => r._id) } }).lean();
  const perms = await Permission.find().lean();
  const name = new Map(perms.map((p) => [p._id, p.name]));
  return roles.map((r) => ({
    ...r,
    permissions: links.filter((l) => l.role_id === r._id).map((l) => name.get(l.permission_id)).filter((n): n is string => !!n).sort(),
  }));
}

export const listPermissions = () => Permission.find().sort({ resource: 1, action: 1 }).lean();

async function permissionIds(names: string[]) {
  const perms = await Permission.find({ name: { $in: names } }).lean();
  const missing = names.filter((n) => !perms.some((p) => p.name === n));
  if (missing.length) throw new AppError('VALIDATION_FAILED', `Unknown permissions: ${missing.join(', ')}`, { field: 'permissions' });
  return perms.map((p) => p._id);
}

async function setRolePermissions(roleId: string, names: string[]) {
  const ids = await permissionIds(names);
  await RolePermission.deleteMany({ role_id: roleId, permission_id: { $nin: ids } });
  for (const pid of ids) {
    await RolePermission.updateOne({ role_id: roleId, permission_id: pid }, { $setOnInsert: { role_id: roleId, permission_id: pid } }, { upsert: true });
  }
}

export async function createRole(input: { name: string; description?: string; permissions?: string[] }) {
  const name = input.name.toUpperCase();
  if (await Role.exists({ name })) throw new AppError('CONFLICT', 'A role with this name already exists.', { field: 'name' });
  const role = await Role.create({ name, description: input.description ?? '', is_system: false });
  await setRolePermissions(role._id, input.permissions ?? []);
  return role;
}

export async function updateRole(id: string, input: { name?: string; description?: string; isActive?: boolean; permissions?: string[] }) {
  const role = await Role.findById(id);
  if (!role) throw notFound('Role');
  if (input.name && input.name.toUpperCase() !== role.name) {
    if (role.is_system) throw new AppError('CONFLICT', 'Built-in roles cannot be renamed.', { field: 'name' });
    if (await Role.exists({ name: input.name.toUpperCase() })) throw new AppError('CONFLICT', 'A role with this name already exists.', { field: 'name' });
    role.name = input.name.toUpperCase();
  }
  if (input.isActive === false && ['ADMIN', 'USER'].includes(role.name)) {
    throw new AppError('CONFLICT', `${role.name} cannot be turned off.`);
  }
  if (input.description !== undefined) role.description = input.description;
  if (input.isActive !== undefined) role.is_active = input.isActive;
  if (input.permissions && role.name === 'ADMIN') throw new AppError('CONFLICT', 'ADMIN always has every permission.');
  await role.save();
  if (input.permissions) await setRolePermissions(role._id, input.permissions);
  return role;
}

export async function deleteRole(id: string) {
  const role = await Role.findById(id);
  if (!role) throw notFound('Role');
  if (role.is_system) throw new AppError('CONFLICT', 'Built-in roles cannot be deleted.');
  await Promise.all([User.updateMany({ 'roles.role_id': id }, { $pull: { roles: { role_id: id } } }), RolePermission.deleteMany({ role_id: id })]);
  await role.deleteOne();
}

export const isSystemRole = (name: string): name is SystemRole => (SYSTEM_ROLES as readonly string[]).includes(name);
