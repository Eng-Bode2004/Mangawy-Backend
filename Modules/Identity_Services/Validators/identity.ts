import { z } from 'zod';
import { LANGUAGES, PROFILE_VISIBILITIES, READING_DIRECTIONS, READING_MODES, SELF_SERVICE_ROLES, THEMES } from '../../../common/constants';
import { TOURS } from '../Models/UserPreferences';

export const username = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'Username needs at least 3 characters.')
  .max(30, 'Username can be at most 30 characters.')
  .regex(/^[a-z0-9_.]+$/, 'Use only letters, numbers, dots and underscores.');
export const email = z.email('Enter a valid email address.').max(255).transform((v) => v.trim().toLowerCase());
export const password = z.string().min(8, 'Use at least 8 characters.').max(128, 'Use at most 128 characters.');
const deviceName = z.string().trim().max(150).optional();
const code = z.string().trim().min(6).max(20);

// ── Auth ────────────────────────────────────────────────────────────────

export const registerBody = z.object({
  username,
  email,
  password,
  displayName: z.string().trim().min(1).max(50).optional(),
  accountType: z.enum(SELF_SERVICE_ROLES).default('USER'),
  language: z.enum(LANGUAGES).optional(),
  deviceName,
});

export const loginBody = z.object({ email, password: z.string().min(1).max(128), deviceName });
export const twoFactorLoginBody = z.object({ challengeToken: z.string().min(10), code, deviceName });
export const oauthBody = z.object({
  idToken: z.string().min(20),
  accountType: z.enum(SELF_SERVICE_ROLES).default('USER'),
  language: z.enum(LANGUAGES).optional(),
  deviceName,
});
export const refreshBody = z.object({ refreshToken: z.string().min(20).max(200) });
export const tokenBody = z.object({ token: z.string().min(10) });
export const forgotBody = z.object({ email });
/** Accepts the API names and the mobile app's enum names (verifyEmail / resetPassword). */
const codePurpose = z
  .enum(['VERIFY_EMAIL', 'PASSWORD_RESET', 'verifyEmail', 'resetPassword'])
  .transform((p) => (p === 'verifyEmail' ? 'VERIFY_EMAIL' : p === 'resetPassword' ? 'PASSWORD_RESET' : p));
export const sendCodeBody = z.object({ email, purpose: codePurpose });
export const verifyCodeBody = z.object({ email, purpose: codePurpose, code: z.string().trim().regex(/^\d{4,8}$/, 'Enter the code from the email.') });
export const resetBody = z.object({ token: z.string().min(10), password });

/** Admin IP allow-list: the whole list, replaced at once (empty = any IP). */
export const ipAllowlistBody = z.object({
  ips: z.array(z.object({ value: z.string().trim().min(1).max(64), label: z.string().trim().max(80).nullish() })).max(100),
});

// ── Me ──────────────────────────────────────────────────────────────────

export const updateAccountBody = z.object({ username });

const nullableUrl = z.union([z.url({ protocol: /^https?$/ }).max(255), z.null()]);
export const updateProfileBody = z
  .object({
    displayName: z.string().trim().min(1).max(50),
    avatarMediaId: z.union([z.uuid(), z.null()]),
    bio: z.string().trim().max(500),
    dateOfBirth: z.union([
      z.iso.date().refine((d) => new Date(d) < new Date() && new Date(d) > new Date('1900-01-01'), 'Enter a real birth date.'),
      z.null(),
    ]),
    countryCode: z.union([z.string().regex(/^[A-Za-z]{2}$/, 'Use a 2-letter country code.'), z.null()]),
    profileVisibility: z.enum(PROFILE_VISIBILITIES),
    websiteUrl: nullableUrl,
    gender: z.union([z.enum(['MALE', 'FEMALE', 'UNSPECIFIED']), z.null()]),
    favoriteLanguage: z.union([z.string().regex(/^[A-Za-z]{2}$/, 'Use a 2-letter language code.'), z.null()]),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field to change.');

const isTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

export const updatePreferencesBody = z
  .object({
    language: z.enum(LANGUAGES),
    timezone: z.string().max(100).refine(isTimeZone, 'Unknown time zone.'),
    theme: z.enum(THEMES),
    readingMode: z.enum(READING_MODES),
    readingDirection: z.enum(READING_DIRECTIONS),
    autoNextChapter: z.boolean(),
    preloadPages: z.number().int().min(0).max(20),
    notificationPreferences: z.record(z.string().regex(/^[a-z_]{2,40}$/), z.boolean()),
    tourSeen: z.enum(TOURS),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field to change.');

export const changePasswordBody = z.object({ currentPassword: z.string().max(128).optional(), newPassword: password });
export const deleteAccountBody = z.object({ password: z.string().max(128).optional() });
export const codeBody = z.object({ code });
export const linkBody = z.object({ idToken: z.string().min(20) });
export const providerParams = z.object({ provider: z.enum(['google', 'apple']).transform((p) => p.toUpperCase() as 'GOOGLE' | 'APPLE') });
export const idParams = z.object({ id: z.uuid('Not a valid id.') });

// ── Public & admin ──────────────────────────────────────────────────────

export const usernameParams = z.object({ username: z.string().trim().min(1).max(30) });

export const listUsersQuery = z.object({
  status: z.enum(['PENDING', 'ACTIVE', 'SUSPENDED', 'BANNED', 'DELETED']).optional(),
  role: z.string().max(50).optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// ── Admin dashboard sign-in ─────────────────────────────────────────────

export const adminLoginBody = z.object({ email, password: z.string().min(1).max(128) });
export const adminCodeBody = z.object({ challengeToken: z.string().min(20).max(100), code: z.string().trim().min(4).max(20) });
export const adminResendBody = z.object({ challengeToken: z.string().min(20).max(100) });
export const auditQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  action: z.string().max(80).optional(),
  actorId: z.uuid().optional(),
});

export const statusBody = z.object({ status: z.enum(['ACTIVE', 'SUSPENDED', 'BANNED']), reason: z.string().trim().max(500).optional() });

const roleName = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9_]{1,49}$/, 'Use capital letters, numbers and underscores.');
export const assignRoleBody = z.object({ role: roleName, expiresAt: z.iso.datetime().optional() });
export const roleParams = z.object({ id: z.uuid(), role: roleName });
export const createRoleBody = z.object({ name: roleName, description: z.string().max(500).optional(), permissions: z.array(z.string().max(100)).max(100).optional() });
export const updateRoleBody = z
  .object({ name: roleName, description: z.string().max(500), isActive: z.boolean(), permissions: z.array(z.string().max(100)).max(100) })
  .partial();
