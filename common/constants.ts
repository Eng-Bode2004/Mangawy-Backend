// Enum values shared by the Identity module (match the data model document).

export const ACCOUNT_STATUSES = ['PENDING', 'ACTIVE', 'SUSPENDED', 'BANNED', 'DELETED'] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];
/** Statuses that may sign in and use the API. */
export const USABLE_STATUSES: readonly AccountStatus[] = ['PENDING', 'ACTIVE'];

export const AUTH_PROVIDERS = ['EMAIL', 'GOOGLE', 'APPLE'] as const;
export type AuthProvider = (typeof AUTH_PROVIDERS)[number];

export const PROFILE_VISIBILITIES = ['PUBLIC', 'PRIVATE'] as const;
export const DEVICE_TYPES = ['MOBILE', 'DESKTOP', 'TABLET', 'TV', 'OTHER'] as const;
export type DeviceType = (typeof DEVICE_TYPES)[number];
export const SESSION_STATUSES = ['ACTIVE', 'REVOKED', 'EXPIRED'] as const;
export const TWO_FACTOR_METHODS = ['TOTP', 'EMAIL'] as const;

export const LANGUAGES = ['ar', 'en', 'es', 'fr', 'zh'] as const;
export const THEMES = ['LIGHT', 'DARK', 'SYSTEM'] as const;
export const READING_MODES = ['VERTICAL', 'PAGED', 'CONTINUOUS'] as const;
export const READING_DIRECTIONS = ['RTL', 'LTR'] as const;

/** Built-in roles. MERCHANT owns shops (website merchant console), CREATOR publishes their own anime (studio). */
export const SYSTEM_ROLES = ['USER', 'MERCHANT', 'CREATOR', 'MODERATOR', 'ADMIN'] as const;
export type SystemRole = (typeof SYSTEM_ROLES)[number];
/** Roles a person may pick when signing up. */
export const SELF_SERVICE_ROLES = ['USER', 'MERCHANT', 'CREATOR'] as const;
