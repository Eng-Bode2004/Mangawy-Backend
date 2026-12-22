import { USABLE_STATUSES, type AccountStatus } from '../../../common/constants';
import { AppError, duplicateKeyField, notFound } from '../../../common/errors';
import { hashPassword, verifyPassword } from '../../../common/crypto';
import { renderEmail } from '../../../infrastructure/email/templates';
import { AuthIdentity, User, UserPreferences, UserProfile, UserSecurity } from '../Models';
import type { IdentityDeps } from './auth';
import { accessOf } from './rbac';
import { identityDto, preferencesDto, profileDto, publicProfileDto, userDto } from './serializers';
import { revokeAllSessions } from './sessions';

/** Everything the apps need about the signed-in person. */
export async function getMe(userId: string) {
  const [user, profile, preferences, access] = await Promise.all([
    User.findById(userId).lean(),
    UserProfile.findOne({ user_id: userId }).lean(),
    UserPreferences.findOne({ user_id: userId }).lean(),
    accessOf(userId),
  ]);
  if (!user) throw notFound('Account');
  return { user: userDto(user), profile: profileDto(profile), preferences: preferencesDto(preferences), ...access };
}

export async function changeUsername(userId: string, username: string) {
  if (await User.exists({ username, _id: { $ne: userId } })) throw new AppError('CONFLICT', 'This username is taken.', { field: 'username' });
  try {
    await User.updateOne({ _id: userId }, { $set: { username } }, { runValidators: true });
  } catch (e) {
    if (duplicateKeyField(e)) throw new AppError('CONFLICT', 'This username is taken.', { field: 'username' });
    throw e;
  }
}

export interface ProfilePatch {
  displayName?: string;
  avatarMediaId?: string | null;
  bio?: string;
  dateOfBirth?: string | null;
  countryCode?: string | null;
  profileVisibility?: 'PUBLIC' | 'PRIVATE';
  websiteUrl?: string | null;
  gender?: 'MALE' | 'FEMALE' | 'UNSPECIFIED' | null;
  favoriteLanguage?: string | null;
}

export async function updateProfile(userId: string, patch: ProfilePatch) {
  const set: Record<string, unknown> = {};
  if (patch.displayName !== undefined) set.display_name = patch.displayName;
  if (patch.avatarMediaId !== undefined) set.avatar_media_id = patch.avatarMediaId;
  if (patch.bio !== undefined) set.bio = patch.bio;
  if (patch.dateOfBirth !== undefined) set.date_of_birth = patch.dateOfBirth ? new Date(`${patch.dateOfBirth}T00:00:00Z`) : null;
  if (patch.countryCode !== undefined) set.country_code = patch.countryCode?.toUpperCase() ?? null;
  if (patch.profileVisibility !== undefined) set.profile_visibility = patch.profileVisibility;
  if (patch.websiteUrl !== undefined) set.website_url = patch.websiteUrl;
  if (patch.gender !== undefined) set.gender = patch.gender;
  if (patch.favoriteLanguage !== undefined) set.favorite_language = patch.favoriteLanguage?.toLowerCase() ?? null;
  const profile = await UserProfile.findOneAndUpdate({ user_id: userId }, { $set: set }, { returnDocument: 'after', runValidators: true }).lean();
  if (!profile) throw notFound('Profile');
  return profileDto(profile);
}

export interface PreferencesPatch {
  language?: string;
  timezone?: string;
  theme?: string;
  readingMode?: string;
  readingDirection?: string;
  autoNextChapter?: boolean;
  preloadPages?: number;
  notificationPreferences?: Record<string, boolean>;
  tourSeen?: string;
}

export async function updatePreferences(userId: string, patch: PreferencesPatch) {
  const set: Record<string, unknown> = {};
  if (patch.language !== undefined) set.language = patch.language;
  if (patch.timezone !== undefined) set.timezone = patch.timezone;
  if (patch.theme !== undefined) set.theme = patch.theme;
  if (patch.readingMode !== undefined) set.reading_mode = patch.readingMode;
  if (patch.readingDirection !== undefined) set.reading_direction = patch.readingDirection;
  if (patch.autoNextChapter !== undefined) set.auto_next_chapter = patch.autoNextChapter;
  if (patch.preloadPages !== undefined) set.preload_pages = patch.preloadPages;
  // Notification switches merge, so the apps can send just the ones that changed.
  for (const [k, v] of Object.entries(patch.notificationPreferences ?? {})) set[`notification_preferences.${k}`] = v;
  const prefs = await UserPreferences.findOneAndUpdate({ user_id: userId }, { $set: set, ...(patch.tourSeen ? { $addToSet: { tours_seen: patch.tourSeen } } : {}) }, { returnDocument: 'after', runValidators: true }).lean();
  if (!prefs) throw notFound('Preferences');
  return preferencesDto(prefs);
}

export async function getSecurity(userId: string) {
  const [s, emailIdentity] = await Promise.all([
    UserSecurity.findOne({ user_id: userId }).select('+recovery_codes_hash').lean(),
    AuthIdentity.findOne({ user_id: userId, provider: 'EMAIL' }).select('+password_hash').lean(),
  ]);
  return {
    twoFactorEnabled: !!s?.two_factor_enabled,
    twoFactorMethod: s?.two_factor_method ?? null,
    recoveryCodesLeft: s?.recovery_codes_hash?.length ?? 0,
    hasPassword: !!emailIdentity?.password_hash,
    lastPasswordChangedAt: s?.last_password_changed_at?.toISOString() ?? null,
    lastSecurityEventAt: s?.last_security_event_at?.toISOString() ?? null,
    lockedUntil: s?.locked_until && s.locked_until.getTime() > Date.now() ? s.locked_until.toISOString() : null,
  };
}

/**
 * Changes the password (current one required), or sets a first password
 * for accounts that only use Google / Apple. Other devices are signed out.
 */
export async function changePassword(userId: string, currentSessionId: string, input: { currentPassword?: string; newPassword: string }, deps: IdentityDeps) {
  const user = await User.findById(userId).lean();
  if (!user) throw notFound('Account');
  let identity = await AuthIdentity.findOne({ user_id: userId, provider: 'EMAIL' }).select('+password_hash');
  if (identity?.password_hash) {
    if (!input.currentPassword || !(await verifyPassword(input.currentPassword, identity.password_hash))) {
      throw new AppError('INVALID_CREDENTIALS', 'Your current password is wrong.', { field: 'currentPassword' });
    }
    identity.password_hash = await hashPassword(input.newPassword);
    await identity.save();
  } else {
    if (!user.email) throw new AppError('CONFLICT', 'Add an email address before setting a password.');
    if (await AuthIdentity.exists({ provider: 'EMAIL', provider_user_id: user.email })) throw new AppError('CONFLICT', 'This email already has a password login.');
    identity = await AuthIdentity.create({
      user_id: userId,
      provider: 'EMAIL',
      provider_user_id: user.email,
      email: user.email,
      password_hash: await hashPassword(input.newPassword),
      is_verified: user.email_verified,
      verified_at: user.email_verified ? new Date() : null,
    });
  }
  const now = new Date();
  await UserSecurity.updateOne({ user_id: userId }, { $set: { last_password_changed_at: now, last_security_event_at: now } });
  const signedOut = await revokeAllSessions(userId, currentSessionId);
  if (user.email) {
    const language = (await UserPreferences.findOne({ user_id: userId }, { language: 1 }).lean())?.language;
    await deps.mailer.send({ to: user.email, kind: 'PASSWORD_CHANGED', ...renderEmail('PASSWORD_CHANGED', language) });
  }
  return { signedOutDevices: signedOut };
}

/** Soft delete: the account stops working at once; data is purged later by a cleanup job. */
export async function deleteAccount(userId: string, password?: string) {
  const identity = await AuthIdentity.findOne({ user_id: userId, provider: 'EMAIL' }).select('+password_hash');
  if (identity?.password_hash && (!password || !(await verifyPassword(password, identity.password_hash)))) {
    throw new AppError('INVALID_CREDENTIALS', 'Your password is wrong.', { field: 'password' });
  }
  await User.updateOne({ _id: userId }, { $set: { account_status: 'DELETED', deleted_at: new Date() } });
  await revokeAllSessions(userId);
  const { removeUserChatData } = await import('../../Community_Services/Services/groups');
  await removeUserChatData(userId, false);
  const { removeUserArenaData } = await import('../../Arena_Services/Services/players');
  await removeUserArenaData(userId, false);
}

// ── Linked sign-in methods ──────────────────────────────────────────────

export async function listIdentities(userId: string) {
  return (await AuthIdentity.find({ user_id: userId }).sort({ created_at: 1 }).lean()).map(identityDto);
}

export async function linkIdentity(userId: string, provider: 'GOOGLE' | 'APPLE', idToken: string, deps: IdentityDeps) {
  const ext = await deps.oauth.verify(provider, idToken);
  const taken = await AuthIdentity.findOne({ provider, provider_user_id: ext.subject }).lean();
  if (taken) {
    if (taken.user_id === userId) return identityDto(taken);
    throw new AppError('CONFLICT', 'This account is already linked to another Mangawy account.');
  }
  if (await AuthIdentity.exists({ user_id: userId, provider })) throw new AppError('CONFLICT', `A ${provider} login is already linked. Unlink it first.`);
  const identity = await AuthIdentity.create({
    user_id: userId,
    provider,
    provider_user_id: ext.subject,
    email: ext.email,
    is_verified: ext.emailVerified,
    verified_at: ext.emailVerified ? new Date() : null,
  });
  return identityDto(identity.toObject());
}

export async function unlinkIdentity(userId: string, identityId: string) {
  const count = await AuthIdentity.countDocuments({ user_id: userId });
  const identity = await AuthIdentity.findOne({ _id: identityId, user_id: userId });
  if (!identity) throw notFound('Login method');
  if (count <= 1) throw new AppError('CONFLICT', 'You need at least one way to sign in.');
  await identity.deleteOne();
}

// ── Public profiles ─────────────────────────────────────────────────────

export async function publicProfile(username: string) {
  const user = await User.findOne({ username: username.toLowerCase() }).lean();
  if (!user || !USABLE_STATUSES.includes(user.account_status as AccountStatus)) throw notFound('Profile');
  const profile = await UserProfile.findOne({ user_id: user._id }).lean();
  if (!profile || profile.profile_visibility !== 'PUBLIC') throw notFound('Profile');
  return publicProfileDto(user, profile);
}
