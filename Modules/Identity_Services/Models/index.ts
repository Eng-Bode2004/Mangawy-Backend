import { AdminAuditLog } from './AdminAuditLog';
import { AdminIpRule } from './AdminIpRule';
import { AdminLoginChallenge } from './AdminLoginChallenge';
import { AuthIdentity } from './AuthIdentity';
import { EmailCode } from './EmailCode';
import { Permission } from './Permission';
import { Role } from './Role';
import { RolePermission } from './RolePermission';
import { User } from './User';
import { UserPreferences } from './UserPreferences';
import { UserProfile } from './UserProfile';
import { UserSecurity } from './UserSecurity';
import { UserSession } from './UserSession';

export * from './AdminAuditLog';
export * from './AdminIpRule';
export * from './AdminLoginChallenge';
export * from './AuthIdentity';
export * from './EmailCode';
export * from './Permission';
export * from './Role';
export * from './RolePermission';
export * from './User';
export * from './UserPreferences';
export * from './UserProfile';
export * from './UserSecurity';
export * from './UserSession';

export const identityModels = [User, AuthIdentity, UserProfile, UserSession, UserSecurity, UserPreferences, Role, Permission, RolePermission, EmailCode, AdminLoginChallenge, AdminAuditLog, AdminIpRule];

/** Builds every index from the schemas (unique, partial unique, compound). */
export async function syncIdentityIndexes() {
  await Promise.all(identityModels.map((m) => (m as { syncIndexes(): Promise<unknown> }).syncIndexes()));
}
