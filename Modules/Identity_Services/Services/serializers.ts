// What the API returns. Database fields stay snake_case as in the data model;
// JSON is camelCase. Secrets (hashes, 2FA secrets) never pass through here.

type Doc = Record<string, any>;
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : null);
const day = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : null);

export const userDto = (u: Doc) => ({
  id: u._id as string,
  username: u.username as string,
  email: (u.email ?? null) as string | null,
  accountStatus: u.account_status as string,
  emailVerified: !!u.email_verified,
  emailVerifiedAt: iso(u.email_verified_at),
  lastLoginAt: iso(u.last_login_at),
  createdAt: iso(u.created_at),
});

export const profileDto = (p: Doc | null) =>
  p && {
    displayName: p.display_name as string,
    avatarMediaId: (p.avatar_media_id ?? null) as string | null,
    bio: (p.bio ?? '') as string,
    dateOfBirth: day(p.date_of_birth),
    countryCode: (p.country_code ?? null) as string | null,
    profileVisibility: p.profile_visibility as string,
    websiteUrl: (p.website_url ?? null) as string | null,
    gender: (p.gender ?? null) as string | null,
    favoriteLanguage: (p.favorite_language ?? null) as string | null,
    updatedAt: iso(p.updated_at),
  };

export const publicProfileDto = (u: Doc, p: Doc) => ({
  username: u.username as string,
  displayName: p.display_name as string,
  avatarMediaId: (p.avatar_media_id ?? null) as string | null,
  bio: (p.bio ?? '') as string,
  countryCode: (p.country_code ?? null) as string | null,
  websiteUrl: (p.website_url ?? null) as string | null,
  joinedAt: iso(u.created_at),
});

export const preferencesDto = (p: Doc | null) =>
  p && {
    language: p.language as string,
    timezone: p.timezone as string,
    theme: p.theme as string,
    readingMode: p.reading_mode as string,
    readingDirection: p.reading_direction as string,
    autoNextChapter: !!p.auto_next_chapter,
    preloadPages: p.preload_pages as number,
    notificationPreferences: (p.notification_preferences ?? {}) as Record<string, boolean>,
    toursSeen: (p.tours_seen ?? []) as string[],
    updatedAt: iso(p.updated_at),
  };

export const sessionDto = (s: Doc, currentSessionId?: string) => ({
  id: s._id as string,
  deviceName: (s.device_name ?? null) as string | null,
  deviceType: s.device_type as string,
  operatingSystem: (s.operating_system ?? null) as string | null,
  browser: (s.browser ?? null) as string | null,
  ipAddress: (s.ip_address ?? null) as string | null,
  lastUsedAt: iso(s.last_used_at),
  createdAt: iso(s.created_at),
  expiresAt: iso(s.expires_at),
  current: s._id === currentSessionId,
});

export const identityDto = (i: Doc) => ({
  id: i._id as string,
  provider: i.provider as string,
  email: (i.email ?? null) as string | null,
  isVerified: !!i.is_verified,
  lastAuthenticatedAt: iso(i.last_authenticated_at),
  createdAt: iso(i.created_at),
});

export const roleDto = (r: Doc) => ({
  id: r._id as string,
  name: r.name as string,
  description: (r.description ?? '') as string,
  isSystem: !!r.is_system,
  isActive: !!r.is_active,
  permissions: (r.permissions ?? undefined) as string[] | undefined,
  createdAt: iso(r.created_at),
});

export const permissionDto = (p: Doc) => ({
  id: p._id as string,
  name: p.name as string,
  resource: p.resource as string,
  action: p.action as string,
  description: (p.description ?? '') as string,
});
