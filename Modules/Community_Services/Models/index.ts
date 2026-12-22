// Community module: chat groups, who is in them, and their messages.
// Every message has a number (seq) that grows by one inside its group. Unread
// counts, read receipts and "only messages since you joined" all compare it.
import { Schema, model } from 'mongoose';
import { ref, tableOptions, uuidId } from '../../Identity_Services/Models/shared';

/** PUBLIC: listed in Discover, anyone can join. PRIVATE: only people with the invite link. */
export const GROUP_VISIBILITIES = ['PUBLIC', 'PRIVATE'] as const;
export type GroupVisibility = (typeof GROUP_VISIBILITIES)[number];
export const SEND_POLICIES = ['ALL', 'ADMINS'] as const;
export const MEMBER_ROLES = ['OWNER', 'ADMIN', 'MEMBER'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export interface IChatGroup {
  _id: string;
  name: string;
  description: string;
  emoji: string;
  photo_media_id: string | null;
  visibility: GroupVisibility;
  send_policy: (typeof SEND_POLICIES)[number];
  invite_code: string;
  member_count: number;
  last_seq: number;
  /** People who join a public group see messages after this one (it was private before). */
  public_from_seq: number;
  pinned_message_id: string | null;
  last_message_at: Date;
  created_at: Date;
  updated_at: Date;
}

const groupSchema = new Schema<IChatGroup>(
  {
    _id: uuidId,
    name: { type: String, required: true, maxlength: 60 },
    description: { type: String, default: '', maxlength: 300 },
    emoji: { type: String, required: true, maxlength: 16 },
    photo_media_id: { type: String, default: null },
    visibility: { type: String, enum: GROUP_VISIBILITIES, required: true },
    send_policy: { type: String, enum: SEND_POLICIES, required: true, default: 'ALL' },
    invite_code: { type: String, required: true, unique: true },
    member_count: { type: Number, required: true, default: 0 },
    last_seq: { type: Number, required: true, default: 0 },
    public_from_seq: { type: Number, required: true, default: 0 },
    pinned_message_id: { type: String, default: null },
    last_message_at: { type: Date, required: true, default: () => new Date() },
  },
  tableOptions('chat_groups'),
);
groupSchema.index({ visibility: 1, member_count: -1, last_message_at: -1 });
export const ChatGroup = model<IChatGroup>('ChatGroup', groupSchema);

export interface IChatMember {
  _id: string;
  group_id: string;
  user_id: string;
  role: MemberRole;
  /** REMOVED: an admin took them out; they cannot come back until an admin allows it. */
  state: 'ACTIVE' | 'REMOVED';
  muted: boolean;
  last_read_seq: number;
  /** They see messages after this one. */
  from_seq: number;
  created_at: Date;
}

const memberSchema = new Schema<IChatMember>(
  {
    _id: uuidId,
    group_id: { type: String, ref: 'ChatGroup', required: true },
    user_id: ref('User'),
    role: { type: String, enum: MEMBER_ROLES, required: true, default: 'MEMBER' },
    state: { type: String, enum: ['ACTIVE', 'REMOVED'], required: true, default: 'ACTIVE' },
    muted: { type: Boolean, required: true, default: false },
    last_read_seq: { type: Number, required: true, default: 0 },
    from_seq: { type: Number, required: true, default: 0 },
  },
  tableOptions('chat_members', 'created'),
);
memberSchema.index({ group_id: 1, user_id: 1 }, { unique: true });
export const ChatMember = model<IChatMember>('ChatMember', memberSchema);

export const SYSTEM_EVENTS = ['created', 'joined', 'left', 'removed', 'renamed', 'made_public', 'made_private', 'pinned'] as const;
export type SystemEvent = (typeof SYSTEM_EVENTS)[number];

export interface IChatMessage {
  _id: string;
  group_id: string;
  seq: number;
  kind: 'USER' | 'SYSTEM';
  /** null once the sender's account is deleted. */
  sender_id: string | null;
  /** Made up by the sender's device, so a message sent twice (bad connection) is stored once. */
  client_id: string | null;
  text: string;
  image_id: string | null;
  reply_to_id: string | null;
  system_event: SystemEvent | null;
  reactions: { user_id: string; emoji: string }[];
  edited_at: Date | null;
  deleted_at: Date | null;
  created_at: Date;
}

const messageSchema = new Schema<IChatMessage>(
  {
    _id: uuidId,
    group_id: { type: String, ref: 'ChatGroup', required: true },
    seq: { type: Number, required: true },
    kind: { type: String, enum: ['USER', 'SYSTEM'], required: true, default: 'USER' },
    sender_id: ref('User', false),
    client_id: { type: String, default: null, maxlength: 64 },
    text: { type: String, default: '', maxlength: 4000 },
    image_id: { type: String, default: null },
    reply_to_id: { type: String, default: null },
    system_event: { type: String, enum: [...SYSTEM_EVENTS, null], default: null },
    reactions: { type: [{ _id: false, user_id: String, emoji: String }], default: [] },
    edited_at: { type: Date, default: null },
    deleted_at: { type: Date, default: null },
  },
  tableOptions('chat_messages', 'created'),
);
messageSchema.index({ group_id: 1, seq: -1 }, { unique: true });
messageSchema.index({ group_id: 1, sender_id: 1, client_id: 1 }, { unique: true, partialFilterExpression: { client_id: { $type: 'string' } } });
export const ChatMessage = model<IChatMessage>('ChatMessage', messageSchema);

export const communityModels = [ChatGroup, ChatMember, ChatMessage];
