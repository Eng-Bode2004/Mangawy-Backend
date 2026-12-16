import { AppError, forbidden, notFound } from '../../../common/errors';
import { AuthIdentity, Role, User, UserProfile, UserSession } from '../Models';
import { PROTECTED_ROLES } from './permissions';
import { accessOf, assignRole, removeRole } from './rbac';
import { identityDto, profileDto, userDto } from './serializers';
import { revokeAllSessions } from './sessions';

export interface Actor {
  userId: string;
  permissions: string[];
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function listUsers(q: { status?: string; role?: string; search?: string; page: number; limit: number }) {
  const filter: Record<string, unknown> = {};
  if (q.status) filter.account_status = q.status;
  if (q.search) {
    const re = new RegExp(escapeRegex(q.search.trim()), 'i');
    const byName = await UserProfile.find({ display_name: re }, { user_id: 1 }).limit(200).lean();
    filter.$or = [{ username: re }, { email: re }, { _id: { $in: byName.map((p) => p.user_id) } }];
  }
  if (q.role) {
    const role = await Role.findOne({ name: q.role.toUpperCase() }).lean();
    filter['roles.role_id'] = role?._id ?? '__no_such_role__';
  }
  const [total, users] = await Promise.all([
    User.countDocuments(filter),
    User.find(filter).sort({ created_at: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
  ]);
  const profiles = await UserProfile.find({ user_id: { $in: users.map((u) => u._id) } }).lean();
  const items = await Promise.all(
    users.map(async (u) => ({
      ...userDto(u),
      displayName: profiles.find((p) => p.user_id === u._id)?.display_name ?? u.username,
      roles: (await accessOf(u._id)).roles,
    })),
  );
  return { items, page: q.page, limit: q.limit, total };
}

export async function getUser(id: string) {
  const user = await User.findById(id).lean();
  if (!user) throw notFound('Account');
  const [profile, identities, activeSessions, access] = await Promise.all([
    UserProfile.findOne({ user_id: id }).lean(),
    AuthIdentity.find({ user_id: id }).lean(),
    UserSession.countDocuments({ user_id: id, status: 'ACTIVE', expires_at: { $gt: new Date() } }),
    accessOf(id),
  ]);
  return { user: userDto(user), profile: profileDto(profile), identities: identities.map(identityDto), activeSessions, ...access };
}

/** Only admins (roles:manage) may act on admins and moderators; nobody acts on themselves here. */
async function assertCanManage(actor: Actor, targetId: string) {
  if (actor.userId === targetId) throw forbidden('Use your own account settings for this.');
  const target = await accessOf(targetId);
  if (target.roles.some((r) => PROTECTED_ROLES.includes(r)) && !actor.permissions.includes('roles:manage')) {
    throw forbidden('Only an admin can change this account.');
  }
}

export async function setStatus(actor: Actor, targetId: string, status: 'ACTIVE' | 'SUSPENDED' | 'BANNED') {
  const user = await User.findById(targetId);
  if (!user) throw notFound('Account');
  if (user.account_status === 'DELETED') throw new AppError('CONFLICT', 'Deleted accounts cannot be changed.');
  await assertCanManage(actor, targetId);
  user.account_status = status;
  await user.save();
  const signedOut = status === 'ACTIVE' ? 0 : await revokeAllSessions(targetId);
  return { user: userDto(user.toObject()), signedOutDevices: signedOut };
}

export async function signOutEverywhere(actor: Actor, targetId: string) {
  if (!(await User.exists({ _id: targetId }))) throw notFound('Account');
  await assertCanManage(actor, targetId);
  return { signedOutDevices: await revokeAllSessions(targetId) };
}

export async function grantRole(actor: Actor, targetId: string, roleName: string, expiresAt: Date | null) {
  if (!(await User.exists({ _id: targetId }))) throw notFound('Account');
  if (PROTECTED_ROLES.includes(roleName.toUpperCase()) && !actor.permissions.includes('roles:manage')) {
    throw forbidden('Only an admin can give this role.');
  }
  await assignRole(targetId, roleName, { assignedBy: actor.userId, expiresAt });
  return accessOf(targetId);
}

export async function revokeRole(actor: Actor, targetId: string, roleName: string) {
  if (PROTECTED_ROLES.includes(roleName.toUpperCase()) && !actor.permissions.includes('roles:manage')) {
    throw forbidden('Only an admin can take this role away.');
  }
  await removeRole(targetId, roleName);
  return accessOf(targetId);
}
