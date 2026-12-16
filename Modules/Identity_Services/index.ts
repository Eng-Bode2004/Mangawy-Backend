import { User } from './Models';
import { syncIdentityIndexes } from './Models';
import { assignRole, seedRolesAndPermissions } from './Services/rbac';

export { identityRouter } from './Routes';
export type { IdentityDeps } from './Services/auth';
export { JwksOAuthVerifier, type OAuthVerifier, type ExternalIdentity } from './Services/oauth';
export { authenticate } from './Middleware/authenticate';
export { authorize, requireRole, requireVerifiedEmail } from './Middleware/authorize';

/** Indexes, built-in roles and permissions. Run once at start-up. */
export async function initIdentity(opts: { bootstrapAdminEmail?: string } = {}) {
  await syncIdentityIndexes();
  await seedRolesAndPermissions();
  // First admin: sign up normally, then start the server with BOOTSTRAP_ADMIN_EMAIL set.
  if (opts.bootstrapAdminEmail) {
    const user = await User.findOne({ email: opts.bootstrapAdminEmail.toLowerCase() }).lean();
    if (user) {
      await assignRole(user._id, 'ADMIN');
      console.info(`[identity] ${user.username} is an admin`);
    } else {
      console.warn(`[identity] BOOTSTRAP_ADMIN_EMAIL ${opts.bootstrapAdminEmail} has no account yet`);
    }
  }
}
