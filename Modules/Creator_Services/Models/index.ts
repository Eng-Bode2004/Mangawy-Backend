// Creator module: people who make their own anime and publish it on Mangawy.
// The titles, seasons and episodes themselves are ordinary catalogue rows
// (Anime_Services); the tables here say whose they are and whether they may be
// shown. Services/publishing.ts turns that into `is_published`.
import { Schema, model } from 'mongoose';
import { ref, tableOptions, uuidId } from '../../Identity_Services/Models/shared';

/** pending: waits for an admin. rejected: can fix it and apply again. suspended: closed by an admin. */
export const CREATOR_STATUSES = ['pending', 'approved', 'rejected', 'suspended'] as const;
export type CreatorStatus = (typeof CREATOR_STATUSES)[number];

export const CREATOR_ACCENTS = ['orange', 'cyan', 'violet', 'pink', 'green', 'gold'] as const;
export type CreatorAccent = (typeof CREATOR_ACCENTS)[number];

export const LINK_KEYS = ['website', 'youtube', 'instagram', 'tiktok', 'x'] as const;
export type CreatorLinks = Partial<Record<(typeof LINK_KEYS)[number], string>>;

export interface ICreator {
  _id: string;
  owner_id: string;
  handle: string;
  name: string;
  tagline: string;
  bio: string;
  accent: CreatorAccent;
  links: CreatorLinks;
  avatar_media_id: string | null;
  banner_media_id: string | null;
  status: CreatorStatus;
  /** Why it was rejected or suspended (shown to the creator). */
  status_reason: string | null;
  /** The badge next to the name. */
  verified: boolean;
  /** Their titles and episodes go out without a review. */
  trusted: boolean;
  /** Storage for their videos. null: the usual allowance. */
  quota_bytes: number | null;
  follower_count: number;
  submitted_at: Date;
  reviewed_at: Date | null;
  reviewed_by: string | null;
  created_at: Date;
  updated_at: Date;
}

const creatorSchema = new Schema<ICreator>(
  {
    _id: uuidId,
    owner_id: { type: String, ref: 'User', required: true, unique: true },
    handle: { type: String, required: true, lowercase: true, maxlength: 24, unique: true },
    name: { type: String, required: true, maxlength: 50 },
    tagline: { type: String, default: '', maxlength: 90 },
    bio: { type: String, required: true, maxlength: 800 },
    accent: { type: String, enum: CREATOR_ACCENTS, default: 'orange' },
    links: { type: Schema.Types.Mixed, default: {} },
    avatar_media_id: ref('MediaAsset', false),
    banner_media_id: ref('MediaAsset', false),
    status: { type: String, enum: CREATOR_STATUSES, required: true, default: 'pending' },
    status_reason: { type: String, maxlength: 500, default: null },
    verified: { type: Boolean, default: false },
    trusted: { type: Boolean, default: false },
    quota_bytes: { type: Number, min: 0, default: null },
    follower_count: { type: Number, default: 0 },
    submitted_at: { type: Date, default: () => new Date() },
    reviewed_at: { type: Date, default: null },
    reviewed_by: { type: String, ref: 'User', default: null },
  },
  { ...tableOptions('creators'), minimize: false },
);
creatorSchema.index({ status: 1, follower_count: -1 });
export const Creator = model<ICreator>('Creator', creatorSchema);

export const TITLE_KINDS = ['series', 'movie', 'short'] as const;
export type CreatorTitleKind = (typeof TITLE_KINDS)[number];
/** draft → review → approved or rejected (fix and send again). removed: taken down by an admin. */
export const TITLE_STATUSES = ['draft', 'review', 'approved', 'rejected', 'removed'] as const;
export type CreatorTitleStatus = (typeof TITLE_STATUSES)[number];
export const RIGHTS_KINDS = ['original', 'licensed', 'public_domain'] as const;
export type RightsKind = (typeof RIGHTS_KINDS)[number];

export interface ICreatorTitle {
  _id: string;
  anime_id: string;
  creator_id: string;
  kind: CreatorTitleKind;
  status: CreatorTitleStatus;
  reason: string | null;
  /** The creator took it off for now. */
  paused: boolean;
  /** What the creator confirmed about owning the work; required before it can be sent. */
  rights: { kind: RightsKind; note: string; confirmed_at: Date } | null;
  /** Viewers can see it right now (kept in step with Anime.is_published). */
  live: boolean;
  first_live_at: Date | null;
  last_episode_at: Date | null;
  submitted_at: Date | null;
  reviewed_at: Date | null;
  reviewed_by: string | null;
  /** Name, story or pictures changed after the review. */
  changed_at: Date | null;
  like_count: number;
  comment_count: number;
  created_at: Date;
  updated_at: Date;
}

const titleSchema = new Schema<ICreatorTitle>(
  {
    _id: uuidId,
    anime_id: { type: String, ref: 'Anime', required: true, unique: true },
    creator_id: ref('Creator'),
    kind: { type: String, enum: TITLE_KINDS, required: true },
    status: { type: String, enum: TITLE_STATUSES, required: true, default: 'draft' },
    reason: { type: String, maxlength: 500, default: null },
    paused: { type: Boolean, default: false },
    rights: {
      type: new Schema({ kind: { type: String, enum: RIGHTS_KINDS, required: true }, note: { type: String, default: '', maxlength: 500 }, confirmed_at: { type: Date, required: true } }, { _id: false }),
      default: null,
    },
    live: { type: Boolean, default: false },
    first_live_at: { type: Date, default: null },
    last_episode_at: { type: Date, default: null },
    submitted_at: { type: Date, default: null },
    reviewed_at: { type: Date, default: null },
    reviewed_by: { type: String, ref: 'User', default: null },
    changed_at: { type: Date, default: null },
    like_count: { type: Number, default: 0 },
    comment_count: { type: Number, default: 0 },
  },
  tableOptions('creator_titles'),
);
titleSchema.index({ creator_id: 1, created_at: -1 });
titleSchema.index({ live: 1, last_episode_at: -1 });
titleSchema.index({ status: 1, submitted_at: 1 });
export const CreatorTitle = model<ICreatorTitle>('CreatorTitle', titleSchema);

export const EPISODE_STATUSES = ['draft', 'review', 'approved', 'rejected'] as const;
export type CreatorEpisodeStatus = (typeof EPISODE_STATUSES)[number];

export interface ICreatorEpisode {
  _id: string;
  episode_id: string;
  anime_id: string;
  creator_id: string;
  status: CreatorEpisodeStatus;
  reason: string | null;
  /** Premiere: approved, but shown from this moment on. */
  publish_at: Date | null;
  live: boolean;
  first_live_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const episodeSchema = new Schema<ICreatorEpisode>(
  {
    _id: uuidId,
    episode_id: { type: String, ref: 'AnimeEpisode', required: true, unique: true },
    anime_id: ref('Anime'),
    creator_id: ref('Creator'),
    status: { type: String, enum: EPISODE_STATUSES, required: true, default: 'draft' },
    reason: { type: String, maxlength: 500, default: null },
    publish_at: { type: Date, default: null },
    live: { type: Boolean, default: false },
    first_live_at: { type: Date, default: null },
  },
  tableOptions('creator_episodes'),
);
episodeSchema.index({ status: 1, live: 1, publish_at: 1 });
export const CreatorEpisode = model<ICreatorEpisode>('CreatorEpisode', episodeSchema);

export interface ICreatorFollow {
  _id: string;
  creator_id: string;
  user_id: string;
  created_at: Date;
}
const followSchema = new Schema<ICreatorFollow>({ _id: uuidId, creator_id: ref('Creator'), user_id: ref('User') }, tableOptions('creator_follows', 'created'));
followSchema.index({ creator_id: 1, user_id: 1 }, { unique: true });
followSchema.index({ creator_id: 1, created_at: -1 });
export const CreatorFollow = model<ICreatorFollow>('CreatorFollow', followSchema);

export interface ITitleLike {
  _id: string;
  anime_id: string;
  user_id: string;
  created_at: Date;
}
const likeSchema = new Schema<ITitleLike>({ _id: uuidId, anime_id: ref('Anime'), user_id: ref('User') }, tableOptions('creator_title_likes', 'created'));
likeSchema.index({ anime_id: 1, user_id: 1 }, { unique: true });
export const TitleLike = model<ITitleLike>('CreatorTitleLike', likeSchema);

export interface ITitleComment {
  _id: string;
  anime_id: string;
  user_id: string;
  text: string;
  pinned: boolean;
  created_at: Date;
}
const commentSchema = new Schema<ITitleComment>(
  { _id: uuidId, anime_id: ref('Anime'), user_id: ref('User'), text: { type: String, required: true, maxlength: 500 }, pinned: { type: Boolean, default: false } },
  tableOptions('creator_title_comments', 'created'),
);
commentSchema.index({ anime_id: 1, pinned: -1, created_at: -1 });
export const TitleComment = model<ITitleComment>('CreatorTitleComment', commentSchema);

export const creatorModels = [Creator, CreatorTitle, CreatorEpisode, CreatorFollow, TitleLike, TitleComment];
