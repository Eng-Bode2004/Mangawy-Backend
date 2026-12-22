// Groups and their members: creating, finding, joining, inviting and managing.
import { AppError, forbidden, notFound } from '../../../common/errors';
import { randomToken } from '../../../common/crypto';
import { User, UserProfile } from '../../Identity_Services/Models';
import { ChatGroup, ChatMember, ChatMessage, type GroupVisibility, type IChatGroup, type IChatMember, type MemberRole } from '../Models';
import { isOnline, tellGroup, tellUsers } from './hub';
import { assertOwnImage, deleteGroupImages, deleteImages, photoUrl } from './images';
import { dtosOf, postSystem, seenFrom } from './messages';

export const MAX_MEMBERS = 500;
const MAX_GROUPS_OWNED = 30;

export interface Person {
  id: string;
  name: string;
  username: string;
}

/** Names for these accounts. Deleted accounts are left out. */
export async function peopleOf(ids: (string | null)[]): Promise<Map<string, Person>> {
  const wanted = [...new Set(ids.filter(Boolean) as string[])];
  if (!wanted.length) return new Map();
  const [users, profiles] = await Promise.all([
    User.find({ _id: { $in: wanted }, account_status: { $ne: 'DELETED' } }, { username: 1 }).lean(),
    UserProfile.find({ user_id: { $in: wanted } }, { user_id: 1, display_name: 1 }).lean(),
  ]);
  const names = new Map(profiles.map((p) => [p.user_id, p.display_name]));
  return new Map(users.map((u) => [u._id, { id: u._id, name: names.get(u._id) || u.username, username: u.username }]));
}

const refused = (reason: string, message: string) => new AppError('FORBIDDEN', message, { details: { reason } });
const newCode = () => randomToken(12);
const LEADERS: MemberRole[] = ['OWNER', 'ADMIN'];
export const isLeader = (m: Pick<IChatMember, 'role'>) => LEADERS.includes(m.role);

export async function memberOf(groupId: string, userId: string) {
  return ChatMember.findOne({ group_id: groupId, user_id: userId, state: 'ACTIVE' }).lean();
}

/** The group and this person's place in it. Someone outside cannot tell a private group exists. */
export async function requireMember(groupId: string, userId: string) {
  const [group, member] = await Promise.all([ChatGroup.findById(groupId).lean(), memberOf(groupId, userId)]);
  if (!group || !member) throw notFound('Group');
  return { group, member };
}

export async function requireLeader(groupId: string, userId: string) {
  const found = await requireMember(groupId, userId);
  if (!isLeader(found.member)) throw refused('ADMINS_ONLY', 'Only the group’s admins can do this.');
  return found;
}

/** What anyone who can see the group (Discover, an invite) may know. */
export const cardDto = (g: IChatGroup, apiBase: string, member?: IChatMember | null) => ({
  id: g._id,
  name: g.name,
  description: g.description,
  emoji: g.emoji,
  photo: photoUrl(g.photo_media_id, apiBase),
  visibility: g.visibility,
  memberCount: g.member_count,
  joined: !!member,
});

const groupDto = (g: IChatGroup, m: IChatMember, apiBase: string) => ({
  ...cardDto(g, apiBase, m),
  sendPolicy: g.send_policy,
  inviteCode: g.invite_code,
  role: m.role,
  muted: m.muted,
  lastReadSeq: m.last_read_seq,
  lastMessageAt: g.last_message_at,
});

export async function myGroups(userId: string, apiBase: string) {
  const members = await ChatMember.find({ user_id: userId, state: 'ACTIVE' }).lean();
  const groups = await ChatGroup.find({ _id: { $in: members.map((m) => m.group_id) } }).sort({ last_message_at: -1 }).lean();
  const mine = new Map(members.map((m) => [m.group_id, m]));
  const [last, unread] = await Promise.all([
    ChatMessage.find({ $or: groups.length ? groups.map((g) => ({ group_id: g._id, seq: g.last_seq })) : [{ _id: '' }] }).lean(),
    Promise.all(
      groups.map((g) => {
        const m = mine.get(g._id)!;
        const after = Math.max(m.last_read_seq, m.from_seq);
        if (after >= g.last_seq) return 0;
        return ChatMessage.countDocuments({ group_id: g._id, seq: { $gt: after }, kind: 'USER', sender_id: { $ne: userId }, deleted_at: null }, { limit: 100 });
      }),
    ),
  ]);
  const lastDtos = new Map((await dtosOf(last)).map((d) => [d.groupId, d]));
  return groups.map((g, i) => {
    const m = mine.get(g._id)!;
    const message = lastDtos.get(g._id);
    return { ...groupDto(g, m, apiBase), unread: unread[i]!, lastMessage: message && message.seq > m.from_seq ? seenFrom(m.from_seq)(message) : null };
  });
}

export async function discover(userId: string, search: string | undefined, apiBase: string) {
  const filter: Record<string, unknown> = { visibility: 'PUBLIC' };
  if (search) {
    const find = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    filter.$or = [{ name: find }, { description: find }];
  }
  const groups = await ChatGroup.find(filter).sort({ member_count: -1, last_message_at: -1 }).limit(60).lean();
  const mine = await ChatMember.find({ user_id: userId, state: 'ACTIVE', group_id: { $in: groups.map((g) => g._id) } }).lean();
  const joined = new Map(mine.map((m) => [m.group_id, m]));
  return groups.map((g) => cardDto(g, apiBase, joined.get(g._id)));
}

export interface GroupInput {
  name: string;
  description: string;
  emoji: string;
  visibility: GroupVisibility;
  photoId?: string | null;
}

export async function createGroup(userId: string, input: GroupInput, apiBase: string) {
  if ((await ChatMember.countDocuments({ user_id: userId, role: 'OWNER', state: 'ACTIVE' })) >= MAX_GROUPS_OWNED) throw new AppError('CONFLICT', 'You own too many groups.', { details: { reason: 'TOO_MANY_GROUPS' } });
  if (input.photoId) await assertOwnImage(userId, input.photoId, null);
  const group = await ChatGroup.create({ name: input.name, description: input.description, emoji: input.emoji, visibility: input.visibility, photo_media_id: input.photoId ?? null, invite_code: newCode(), member_count: 1 });
  await ChatMember.create({ group_id: group._id, user_id: userId, role: 'OWNER' });
  await postSystem(group._id, 'created', userId);
  return detail(group._id, userId, apiBase);
}

/** Everything a member's page needs. */
export async function detail(groupId: string, userId: string, apiBase: string) {
  const { group, member } = await requireMember(groupId, userId);
  const members = await ChatMember.find({ group_id: groupId, state: 'ACTIVE' }).sort({ created_at: 1 }).lean();
  const people = await peopleOf(members.map((m) => m.user_id));
  const pinned = group.pinned_message_id ? await ChatMessage.findOne({ _id: group.pinned_message_id, deleted_at: null, seq: { $gt: member.from_seq } }).lean() : null;
  const rank = { OWNER: 0, ADMIN: 1, MEMBER: 2 };
  return {
    ...groupDto(group, member, apiBase),
    pinned: pinned ? seenFrom(member.from_seq)((await dtosOf([pinned]))[0]!) : null,
    members: members
      .flatMap((m) => {
        const p = people.get(m.user_id);
        return p ? [{ ...p, role: m.role, online: isOnline(m.user_id), lastReadSeq: m.last_read_seq }] : [];
      })
      .sort((a, b) => rank[a.role] - rank[b.role]),
  };
}

export async function updateGroup(groupId: string, userId: string, patch: Partial<GroupInput> & { sendPolicy?: IChatGroup['send_policy'] }, apiBase: string) {
  const { group } = await requireLeader(groupId, userId);
  if (patch.photoId && patch.photoId !== group.photo_media_id) await assertOwnImage(userId, patch.photoId, null);
  const set: Partial<IChatGroup> = {};
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.description !== undefined) set.description = patch.description;
  if (patch.emoji !== undefined) set.emoji = patch.emoji;
  if (patch.sendPolicy !== undefined) set.send_policy = patch.sendPolicy;
  if (patch.photoId !== undefined) set.photo_media_id = patch.photoId;
  const opened = patch.visibility === 'PUBLIC' && group.visibility === 'PRIVATE';
  const closed = patch.visibility === 'PRIVATE' && group.visibility === 'PUBLIC';
  if (patch.visibility) set.visibility = patch.visibility;
  // What was said in private stays with the people who were there.
  if (opened) set.public_from_seq = group.last_seq;
  await ChatGroup.updateOne({ _id: groupId }, { $set: set });
  if (patch.photoId !== undefined && group.photo_media_id && patch.photoId !== group.photo_media_id) await deleteImages([group.photo_media_id]);
  if (set.name && set.name !== group.name) await postSystem(groupId, 'renamed', userId, set.name);
  if (opened) await postSystem(groupId, 'made_public', userId);
  if (closed) await postSystem(groupId, 'made_private', userId);
  await tellGroup(groupId, { type: 'group', groupId });
  return detail(groupId, userId, apiBase);
}

const recount = async (groupId: string) => ChatGroup.updateOne({ _id: groupId }, { member_count: await ChatMember.countDocuments({ group_id: groupId, state: 'ACTIVE' }) });

async function addMember(group: IChatGroup, userId: string) {
  const existing = await ChatMember.findOne({ group_id: group._id, user_id: userId }).lean();
  if (existing?.state === 'ACTIVE') return;
  if (existing) throw refused('REMOVED_FROM_GROUP', 'An admin removed you from this group.');
  if (group.member_count >= MAX_MEMBERS) throw new AppError('CONFLICT', 'This group is full.', { details: { reason: 'GROUP_FULL' } });
  const from = group.visibility === 'PRIVATE' ? group.last_seq : group.public_from_seq;
  try {
    await ChatMember.create({ group_id: group._id, user_id: userId, from_seq: from, last_read_seq: group.last_seq });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) return; // Pressed twice.
    throw e;
  }
  await recount(group._id);
  await postSystem(group._id, 'joined', userId);
  await tellGroup(group._id, { type: 'group', groupId: group._id });
}

export async function joinPublic(groupId: string, userId: string, apiBase: string) {
  const group = await ChatGroup.findById(groupId).lean();
  if (!group || (group.visibility !== 'PUBLIC' && !(await memberOf(groupId, userId)))) throw notFound('Group');
  await addMember(group, userId);
  return detail(groupId, userId, apiBase);
}

const byCode = async (code: string) => {
  const group = await ChatGroup.findOne({ invite_code: code }).lean();
  if (!group) throw notFound('Invite');
  return group;
};
export async function invitePreview(code: string, userId: string, apiBase: string) {
  const group = await byCode(code);
  return cardDto(group, apiBase, await memberOf(group._id, userId));
}
export async function joinByInvite(code: string, userId: string, apiBase: string) {
  const group = await byCode(code);
  await addMember(group, userId);
  return detail(group._id, userId, apiBase);
}
/** A new invite link; the old one stops working. */
export async function resetInvite(groupId: string, userId: string) {
  await requireLeader(groupId, userId);
  const inviteCode = newCode();
  await ChatGroup.updateOne({ _id: groupId }, { invite_code: inviteCode });
  await tellGroup(groupId, { type: 'group', groupId });
  return { inviteCode };
}

export async function deleteGroup(groupId: string) {
  const group = await ChatGroup.findById(groupId).lean();
  if (!group) return;
  const members = await ChatMember.find({ group_id: groupId, state: 'ACTIVE' }, { user_id: 1 }).lean();
  await ChatGroup.deleteOne({ _id: groupId });
  await ChatMember.deleteMany({ group_id: groupId });
  await ChatMessage.deleteMany({ group_id: groupId });
  tellUsers(members.map((m) => m.user_id), { type: 'removed', groupId });
  await deleteImages([group.photo_media_id]);
  await deleteGroupImages(groupId);
}
export async function deleteOwnGroup(groupId: string, userId: string) {
  const { member } = await requireMember(groupId, userId);
  if (member.role !== 'OWNER') throw refused('OWNER_ONLY', 'Only the group’s owner can do this.');
  await deleteGroup(groupId);
}

/** The owner's place goes to the longest-standing admin, else member. The last one out closes the group. */
export async function leaveGroup(groupId: string, userId: string) {
  const { member } = await requireMember(groupId, userId);
  await ChatMember.deleteOne({ _id: member._id });
  const heirs = await ChatMember.find({ group_id: groupId, state: 'ACTIVE' }).sort({ created_at: 1 }).lean();
  if (!heirs.length) return deleteGroup(groupId);
  if (member.role === 'OWNER') await ChatMember.updateOne({ _id: (heirs.find((h) => h.role === 'ADMIN') ?? heirs[0]!)._id }, { role: 'OWNER' });
  await recount(groupId);
  await postSystem(groupId, 'left', userId);
  tellUsers([userId], { type: 'removed', groupId });
  await tellGroup(groupId, { type: 'group', groupId });
}

/** Admins remove members; only the owner removes admins. */
export async function removeMember(groupId: string, userId: string, targetId: string) {
  const { member } = await requireLeader(groupId, userId);
  const target = await memberOf(groupId, targetId);
  if (!target) throw notFound('Member');
  if (target.role === 'OWNER' || targetId === userId || (target.role === 'ADMIN' && member.role !== 'OWNER')) throw forbidden();
  await ChatMember.updateOne({ _id: target._id }, { state: 'REMOVED', role: 'MEMBER' });
  await recount(groupId);
  await postSystem(groupId, 'removed', targetId);
  tellUsers([targetId], { type: 'removed', groupId });
  await tellGroup(groupId, { type: 'group', groupId });
}
export async function removedPeople(groupId: string, userId: string) {
  await requireLeader(groupId, userId);
  const rows = await ChatMember.find({ group_id: groupId, state: 'REMOVED' }, { user_id: 1 }).lean();
  return [...(await peopleOf(rows.map((r) => r.user_id))).values()];
}
/** They may join again (with the link, or from Discover). */
export async function allowBack(groupId: string, userId: string, targetId: string) {
  await requireLeader(groupId, userId);
  await ChatMember.deleteOne({ group_id: groupId, user_id: targetId, state: 'REMOVED' });
}

export async function setRole(groupId: string, userId: string, targetId: string, role: MemberRole) {
  const { member } = await requireMember(groupId, userId);
  if (member.role !== 'OWNER') throw refused('OWNER_ONLY', 'Only the group’s owner can do this.');
  if (targetId === userId) throw forbidden();
  const r = await ChatMember.updateOne({ group_id: groupId, user_id: targetId, state: 'ACTIVE' }, { role });
  if (!r.matchedCount) throw notFound('Member');
  if (role === 'OWNER') await ChatMember.updateOne({ _id: member._id }, { role: 'ADMIN' });
  await tellGroup(groupId, { type: 'group', groupId });
}

export async function setMuted(groupId: string, userId: string, muted: boolean) {
  const { member } = await requireMember(groupId, userId);
  await ChatMember.updateOne({ _id: member._id }, { muted });
  tellUsers([userId], { type: 'group', groupId });
}

export async function markRead(groupId: string, userId: string, seq: number) {
  const { group, member } = await requireMember(groupId, userId);
  const upTo = Math.min(seq, group.last_seq);
  if (upTo <= member.last_read_seq) return;
  await ChatMember.updateOne({ _id: member._id }, { $max: { last_read_seq: upTo } });
  await tellGroup(groupId, { type: 'read', groupId, userId, seq: upTo });
}

export async function typing(groupId: string, userId: string) {
  await requireMember(groupId, userId);
  const person = (await peopleOf([userId])).get(userId);
  if (person) await tellGroup(groupId, { type: 'typing', groupId, user: person }, { except: userId });
}

/** A closed account leaves its groups. With `erase` (deleted for good) its messages, pictures and reactions go too. */
export async function removeUserChatData(userId: string, erase: boolean) {
  if (erase) {
    const pictures = await ChatMessage.find({ sender_id: userId, image_id: { $ne: null } }, { image_id: 1 }).lean();
    await ChatMessage.updateMany({ sender_id: userId, kind: 'USER' }, { $set: { text: '', image_id: null, deleted_at: new Date(), reactions: [] } });
    await ChatMessage.updateMany({ 'reactions.user_id': userId }, { $pull: { reactions: { user_id: userId } } });
    await deleteImages(pictures.map((m) => m.image_id));
  }
  const places = await ChatMember.find({ user_id: userId, state: 'ACTIVE' }, { group_id: 1 }).lean();
  for (const p of places) await leaveGroup(p.group_id, userId);
  if (erase) {
    await ChatMember.deleteMany({ user_id: userId });
    await ChatMessage.updateMany({ sender_id: userId }, { $set: { sender_id: null, client_id: null } });
  }
  return places.length;
}

