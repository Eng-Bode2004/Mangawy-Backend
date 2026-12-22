// Messages: sending, replying, reacting, editing, deleting, pinning, searching.
import { AppError, forbidden, notFound } from '../../../common/errors';
import { ChatGroup, ChatMember, ChatMessage, type IChatMessage, type SystemEvent } from '../Models';
import { isLeader, peopleOf, requireLeader, requireMember, type Person } from './groups';
import { tellGroup } from './hub';
import { assertOwnImage, deleteImages } from './images';

const EDIT_MS = 15 * 60_000;

export interface MessageDto {
  id: string;
  groupId: string;
  seq: number;
  kind: 'USER' | 'SYSTEM';
  /** null: the account was deleted. */
  sender: Person | null;
  text: string;
  imageId: string | null;
  replyTo: { id: string; seq: number; sender: Person | null; text: string; image: boolean; deleted: boolean } | null;
  event: SystemEvent | null;
  reactions: { userId: string; emoji: string }[];
  edited: boolean;
  deleted: boolean;
  clientId: string | null;
  at: Date;
}

export async function dtosOf(messages: IChatMessage[]): Promise<MessageDto[]> {
  const replyIds = messages.flatMap((m) => m.reply_to_id ?? []);
  const replies = new Map((replyIds.length ? await ChatMessage.find({ _id: { $in: replyIds } }).lean() : []).map((m) => [m._id, m]));
  const people = await peopleOf([...messages, ...replies.values()].map((m) => m.sender_id));
  const who = (id: string | null) => (id ? (people.get(id) ?? null) : null);
  return messages.map((m) => {
    const r = m.reply_to_id && !m.deleted_at ? replies.get(m.reply_to_id) : undefined;
    return {
      id: m._id,
      groupId: m.group_id,
      seq: m.seq,
      kind: m.kind,
      sender: who(m.sender_id),
      text: m.text,
      imageId: m.image_id,
      replyTo: r ? { id: r._id, seq: r.seq, sender: who(r.sender_id), text: r.text.slice(0, 200), image: !!r.image_id, deleted: !!r.deleted_at } : null,
      event: m.system_event,
      reactions: m.reactions.map((x) => ({ userId: x.user_id, emoji: x.emoji })),
      edited: !!m.edited_at,
      deleted: !!m.deleted_at,
      clientId: m.client_id,
      at: m.created_at,
    };
  });
}

/** A quote of something said before this person joined does not show them what it said. */
export const seenFrom = (fromSeq: number) => (m: MessageDto): MessageDto => (m.replyTo && m.replyTo.seq <= fromSeq ? { ...m, replyTo: null } : m);

async function post(groupId: string, fields: Partial<IChatMessage>) {
  const group = await ChatGroup.findOneAndUpdate({ _id: groupId }, { $inc: { last_seq: 1 }, $set: { last_message_at: new Date() } }, { returnDocument: 'after', projection: { last_seq: 1 } }).lean();
  if (!group) throw notFound('Group');
  const message = (await ChatMessage.create({ ...fields, group_id: groupId, seq: group.last_seq })).toObject() as IChatMessage;
  const dto = (await dtosOf([message]))[0]!;
  await tellGroup(groupId, (from) => ({ type: 'message', groupId, message: seenFrom(from)(dto) }), { seq: dto.seq });
  return dto;
}

/** "Mona joined": a line in the conversation, not from anyone. */
export const postSystem = (groupId: string, event: SystemEvent, aboutId: string, text = '') => post(groupId, { kind: 'SYSTEM', system_event: event, sender_id: aboutId, text });

export async function send(groupId: string, userId: string, input: { text: string; imageId?: string | null; replyTo?: string | null; clientId: string }) {
  const { group, member } = await requireMember(groupId, userId);
  if (group.send_policy === 'ADMINS' && !isLeader(member)) throw new AppError('FORBIDDEN', 'Only admins can send messages here.', { details: { reason: 'ADMINS_ONLY' } });
  const sent = () => ChatMessage.findOne({ group_id: groupId, sender_id: userId, client_id: input.clientId }).lean();
  const already = await sent();
  if (already) return (await dtosOf([already]))[0]!;
  if (input.imageId) await assertOwnImage(userId, input.imageId, groupId);
  if (input.replyTo && !(await ChatMessage.exists({ _id: input.replyTo, group_id: groupId, seq: { $gt: member.from_seq } }))) throw notFound('Message');
  let dto: MessageDto;
  try {
    dto = await post(groupId, { sender_id: userId, client_id: input.clientId, text: input.text, image_id: input.imageId ?? null, reply_to_id: input.replyTo ?? null });
  } catch (e) {
    const twin = (e as { code?: number }).code === 11000 ? await sent() : null;
    if (!twin) throw e;
    return (await dtosOf([twin]))[0]!;
  }
  await ChatMember.updateOne({ _id: member._id }, { $max: { last_read_seq: dto.seq } });
  return dto;
}

/** Oldest first. `before` pages back; `search` looks through everything this person may see. */
export async function list(groupId: string, userId: string, q: { before?: number; search?: string; limit: number }) {
  const { member } = await requireMember(groupId, userId);
  const filter: Record<string, unknown> = { group_id: groupId, seq: { $gt: member.from_seq, ...(q.before !== undefined && { $lt: q.before }) } };
  if (q.search) Object.assign(filter, { kind: 'USER', deleted_at: null, text: { $regex: q.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } });
  const rows = await ChatMessage.find(filter).sort({ seq: -1 }).limit(q.limit + 1).lean();
  return { items: (await dtosOf(rows.slice(0, q.limit).reverse())).map(seenFrom(member.from_seq)), hasMore: rows.length > q.limit };
}

/** A message this person can see, with their place in its group. */
async function visible(messageId: string, userId: string) {
  const message = await ChatMessage.findOne({ _id: messageId, kind: 'USER' }).lean();
  if (!message) throw notFound('Message');
  const { group, member } = await requireMember(message.group_id, userId);
  if (message.seq <= member.from_seq) throw notFound('Message');
  return { message, group, member };
}

async function changed(messageId: string, viewer: { from_seq: number }) {
  const message = await ChatMessage.findById(messageId).lean();
  if (!message) throw notFound('Message');
  const dto = (await dtosOf([message]))[0]!;
  await tellGroup(dto.groupId, (from) => ({ type: 'message-changed', groupId: dto.groupId, message: seenFrom(from)(dto) }), { seq: dto.seq });
  return seenFrom(viewer.from_seq)(dto);
}

export async function edit(messageId: string, userId: string, text: string) {
  const { message, member } = await visible(messageId, userId);
  if (message.sender_id !== userId || message.deleted_at) throw forbidden();
  if (Date.now() - message.created_at.getTime() > EDIT_MS) throw new AppError('CONFLICT', 'Messages can be edited for 15 minutes.', { details: { reason: 'TOO_LATE' } });
  await ChatMessage.updateOne({ _id: messageId, deleted_at: null }, { text, edited_at: new Date() });
  return changed(messageId, member);
}

/** For everyone: the sender's own, or any message when an admin of the group does it. */
export async function remove(messageId: string, userId: string) {
  const { message, member } = await visible(messageId, userId);
  if (message.sender_id !== userId && !isLeader(member)) throw forbidden();
  await ChatMessage.updateOne({ _id: messageId }, { text: '', image_id: null, reactions: [], deleted_at: message.deleted_at ?? new Date() });
  await deleteImages([message.image_id]);
  const unpinned = await ChatGroup.updateOne({ _id: message.group_id, pinned_message_id: messageId }, { pinned_message_id: null });
  if (unpinned.modifiedCount) await tellGroup(message.group_id, { type: 'group', groupId: message.group_id });
  return changed(messageId, member);
}

/** One reaction each, as in WhatsApp; null takes it back. */
export async function react(messageId: string, userId: string, emoji: string | null) {
  const { message, member } = await visible(messageId, userId);
  if (message.deleted_at) throw notFound('Message');
  await ChatMessage.updateOne({ _id: messageId }, [
    { $set: { reactions: { $concatArrays: [{ $filter: { input: '$reactions', cond: { $ne: ['$$this.user_id', userId] } } }, emoji ? [{ user_id: userId, emoji: { $literal: emoji } }] : []] } } },
  ], { updatePipeline: true });
  return changed(messageId, member);
}

export async function pin(groupId: string, userId: string, messageId: string | null) {
  await requireLeader(groupId, userId);
  if (messageId && !(await ChatMessage.exists({ _id: messageId, group_id: groupId, kind: 'USER', deleted_at: null }))) throw notFound('Message');
  await ChatGroup.updateOne({ _id: groupId }, { pinned_message_id: messageId });
  if (messageId) await postSystem(groupId, 'pinned', userId);
  await tellGroup(groupId, { type: 'group', groupId });
}

/** May this person open this chat picture? */
export async function canSeeImage(groupId: string, userId: string, imageId: string) {
  const { member } = await requireMember(groupId, userId);
  return !!(await ChatMessage.exists({ group_id: groupId, image_id: imageId, seq: { $gt: member.from_seq } }));
}
