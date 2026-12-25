import type { SystemRole } from '../../../common/constants';

// The permission catalogue and what each built-in role gets. Seeded at
// start-up (idempotent); admins can add roles and change grants later.

export const PERMISSIONS = {
  'admin:access': 'Open the admin dashboard',
  'users:read': 'See any account, including private details and status',
  'users:update_status': 'Suspend, ban or reactivate accounts',
  'sessions:revoke_any': 'Sign any account out of its devices',
  'roles:read': 'See roles and permissions',
  'roles:manage': 'Create, edit and delete roles and their permissions',
  'roles:assign': 'Give roles to accounts and take them away',
  'shops:create': 'Open a shop (merchant console)',
  'shops:review': 'Approve or reject shops',
  'studio:use': 'Run a creator studio: make titles and upload their own videos',
  'creators:review': 'Approve creators and what they publish',
  'content:moderate': 'Hide community posts and comments',
  'catalog:manage': 'Create and publish anime, seasons and episodes; import metadata',
  'streaming:manage': 'Register content providers, streaming assets and subtitles',
  'licenses:manage': 'Verify distribution agreements, manage licenses and access rules',
  'app:release': 'Put out updates of the mobile app',
} as const;

export type PermissionName = keyof typeof PERMISSIONS;

export const ROLE_GRANTS: Record<SystemRole, { description: string; permissions: PermissionName[] }> = {
  USER: { description: 'Every account: read, watch, compete and shop', permissions: [] },
  MERCHANT: { description: 'Shop owner: runs a shop after Mangawy verifies it', permissions: ['shops:create'] },
  CREATOR: { description: 'Content creator: publishes their own anime after Mangawy approves the studio', permissions: ['studio:use'] },
  MODERATOR: {
    description: 'Keeps the community safe and reviews shops and creators',
    permissions: ['admin:access', 'users:read', 'users:update_status', 'sessions:revoke_any', 'shops:review', 'creators:review', 'content:moderate'],
  },
  ADMIN: { description: 'Full access', permissions: Object.keys(PERMISSIONS) as PermissionName[] },
};

/** Roles whose members only an ADMIN may suspend, ban or edit. */
export const PROTECTED_ROLES = ['ADMIN', 'MODERATOR'];
