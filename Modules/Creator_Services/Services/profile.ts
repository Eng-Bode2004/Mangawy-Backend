// The creator's own profile: applying, editing, and the admin's review of it.
import { AppError, notFound } from '../../../common/errors';
import type { Mailer } from '../../../infrastructure/email/mailer';
import { renderEmail, type EmailTemplate } from '../../../infrastructure/email/templates';
import { User, UserPreferences } from '../../Identity_Services/Models';
import { assignRole } from '../../Identity_Services/Services/rbac';
import { Creator, CreatorEpisode, CreatorTitle, type CreatorAccent, type CreatorLinks, type CreatorStatus, type ICreator } from '../Models';
import { deletePictures, ownPicture, pictureUrl } from './pictures';
import { syncCreator } from './publishing';

export interface ProfileInput {
  handle: string;
  name: string;
  tagline: string;
  bio: string;
  accent: CreatorAccent;
  links: CreatorLinks;
  avatar?: string | null;
  banner?: string | null;
}

const RESERVED = new Set(['admin', 'mangawy', 'support', 'help', 'official', 'studio', 'creator', 'creators', 'me', 'hub', 'new', 'moderator', 'staff', 'title', 'titles']);

/** Anyone. */
export const publicCreatorDto = (c: ICreator, base: string) => ({
  id: c._id,
  handle: c.handle,
  name: c.name,
  tagline: c.tagline,
  bio: c.bio,
  accent: c.accent,
  links: c.links ?? {},
  avatarUrl: pictureUrl(c.avatar_media_id, base),
  bannerUrl: pictureUrl(c.banner_media_id, base),
  verified: c.verified,
  followers: c.follower_count,
  joinedAt: c.created_at,
});

/** The creator and admins. */
export const creatorDto = (c: ICreator, base: string) => ({
  ...publicCreatorDto(c, base),
  ownerId: c.owner_id,
  status: c.status,
  reason: c.status_reason,
  trusted: c.trusted,
  submittedAt: c.submitted_at,
  reviewedAt: c.reviewed_at,
});

/** An existing account becomes a creator too (it keeps watching as before). */
export const becomeCreator = (userId: string) => assignRole(userId, 'CREATOR');

export const creatorOf = (ownerId: string) => Creator.findOne({ owner_id: ownerId }).lean<ICreator>();

export async function ownCreator(ownerId: string): Promise<ICreator> {
  const c = await creatorOf(ownerId);
  if (!c) throw new AppError('NOT_FOUND', 'Set up your creator profile first.', { details: { reason: 'NO_PROFILE' } });
  return c;
}

export async function handleFree(handle: string, ownerId: string) {
  const h = handle.toLowerCase();
  return !RESERVED.has(h) && !(await Creator.exists({ handle: h, owner_id: { $ne: ownerId } }));
}

/** Applies as a creator, sends a rejected application again, or edits the profile. */
export async function saveProfile(ownerId: string, input: ProfileInput) {
  const before = await creatorOf(ownerId);
  if (before?.status === 'suspended') throw new AppError('FORBIDDEN', 'Your studio is suspended, so it cannot be changed.', { details: { reason: 'SUSPENDED' } });
  if (!(await handleFree(input.handle, ownerId))) throw new AppError('CONFLICT', 'This handle is taken.', { field: 'handle' });
  const fields = {
    handle: input.handle.toLowerCase(),
    name: input.name,
    tagline: input.tagline,
    bio: input.bio,
    accent: input.accent,
    links: input.links,
    avatar_media_id: await ownPicture(ownerId, input.avatar, 'avatar'),
    banner_media_id: await ownPicture(ownerId, input.banner, 'banner'),
    // The badge vouches for a name: a new one has to be checked again.
    ...(before?.verified && before.name !== input.name ? { verified: false } : {}),
  };
  const apply = !before || before.status === 'rejected' ? { status: 'pending' as CreatorStatus, status_reason: null, submitted_at: new Date(), reviewed_at: null, reviewed_by: null } : {};
  const saved = before
    ? await Creator.findOneAndUpdate({ _id: before._id }, { $set: { ...fields, ...apply } }, { returnDocument: 'after' }).orFail().lean<ICreator>()
    : ((await Creator.create({ owner_id: ownerId, ...fields, ...apply })).toObject() as ICreator);
  if (before) await deletePictures([before.avatar_media_id, before.banner_media_id].filter((id) => id !== saved.avatar_media_id && id !== saved.banner_media_id));
  if (before && before.name !== saved.name) await renameStudio(saved);
  return saved;
}

/** Their titles name them as the studio. */
async function renameStudio(c: ICreator) {
  const { Anime } = await import('../../Anime_Services/Models');
  const ids = (await CreatorTitle.find({ creator_id: c._id }, { anime_id: 1 }).lean()).map((t) => t.anime_id);
  await Anime.updateMany({ _id: { $in: ids } }, { studios: [c.name] });
}

// ── Admin ────────────────────────────────────────────────────────────────

const MOVES = {
  approve: { from: ['pending', 'rejected', 'suspended'], to: 'approved', mail: 'CREATOR_APPROVED' },
  reject: { from: ['pending'], to: 'rejected', mail: 'CREATOR_REJECTED' },
  suspend: { from: ['approved'], to: 'suspended', mail: 'CREATOR_SUSPENDED' },
} as const;
export type CreatorAction = keyof typeof MOVES;

export async function reviewCreator(adminId: string, id: string, action: CreatorAction, reason: string | null, mailer: Mailer) {
  const move = MOVES[action];
  const c = await Creator.findOneAndUpdate(
    { _id: id, status: { $in: [...move.from] } },
    { $set: { status: move.to, status_reason: reason, reviewed_at: new Date(), reviewed_by: adminId } },
    { returnDocument: 'after' },
  ).lean<ICreator>();
  if (!c) {
    if (!(await Creator.exists({ _id: id }))) throw notFound('Creator');
    throw new AppError('CONFLICT', 'This creator was already reviewed. Refresh the page.');
  }
  await syncCreator(c._id);
  await mailCreator(c, move.mail, mailer, c.name, reason ?? undefined);
  return c;
}

export async function setPrivileges(id: string, input: { verified?: boolean; trusted?: boolean; quotaBytes?: number | null }) {
  const set = {
    ...(input.verified !== undefined ? { verified: input.verified } : {}),
    ...(input.trusted !== undefined ? { trusted: input.trusted } : {}),
    ...(input.quotaBytes !== undefined ? { quota_bytes: input.quotaBytes } : {}),
  };
  const c = await Creator.findOneAndUpdate({ _id: id }, { $set: set }, { returnDocument: 'after' }).lean<ICreator>();
  if (!c) throw notFound('Creator');
  return c;
}

/** Emails the creator. Never throws: the change itself is already saved. */
export async function mailCreator(c: Pick<ICreator, 'owner_id'>, template: EmailTemplate, mailer: Mailer, subject: string, note?: string) {
  try {
    const owner = await User.findById(c.owner_id, { email: 1 }).lean();
    if (!owner?.email) return;
    const language = (await UserPreferences.findOne({ user_id: c.owner_id }, { language: 1 }).lean())?.language;
    await mailer.send({ to: owner.email, kind: template as 'CREATOR_APPROVED', ...renderEmail(template, language, { subject, note }) });
  } catch (e) {
    console.error('[creators] could not email the creator', e);
  }
}

/** Part of deleting an account for good: their studio with everything in it, and what they liked, followed and wrote. */
export async function removeUserCreatorData(userId: string) {
  const { CreatorFollow, TitleComment, TitleLike } = await import('../Models');
  const { deleteTitle } = await import('./studio');
  const { deleteAllPictures } = await import('./pictures');
  const c = await creatorOf(userId);
  let titles = 0;
  if (c) {
    // Off the site first, whatever happens to the files below.
    await Creator.updateOne({ _id: c._id }, { status: 'suspended', status_reason: 'The account was deleted.' });
    await syncCreator(c._id);
    for (const t of await CreatorTitle.find({ creator_id: c._id }, { anime_id: 1 }).lean()) {
      await deleteTitle(c, t.anime_id, true);
      titles++;
    }
    await CreatorFollow.deleteMany({ creator_id: c._id });
    await CreatorEpisode.deleteMany({ creator_id: c._id });
    await Creator.deleteOne({ _id: c._id });
  }
  await deleteAllPictures(userId);
  for (const f of await CreatorFollow.find({ user_id: userId }).lean()) await Creator.updateOne({ _id: f.creator_id }, { $inc: { follower_count: -1 } });
  for (const l of await TitleLike.find({ user_id: userId }).lean()) await CreatorTitle.updateOne({ anime_id: l.anime_id }, { $inc: { like_count: -1 } });
  for (const m of await TitleComment.find({ user_id: userId }).lean()) await CreatorTitle.updateOne({ anime_id: m.anime_id }, { $inc: { comment_count: -1 } });
  await Promise.all([CreatorFollow.deleteMany({ user_id: userId }), TitleLike.deleteMany({ user_id: userId }), TitleComment.deleteMany({ user_id: userId })]);
  return { creators: c ? 1 : 0, titles };
}
