import { createRemoteJWKSet, jwtVerify } from 'jose';
import { env } from '../../../config/env';
import { AppError } from '../../../common/errors';

// Google / Apple sign-in: the app or website gets an ID token from the
// provider's SDK and sends it here; we check its signature, issuer and
// audience against the provider's published keys.

export interface ExternalIdentity {
  provider: 'GOOGLE' | 'APPLE';
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
}

export interface OAuthVerifier {
  verify(provider: 'GOOGLE' | 'APPLE', idToken: string): Promise<ExternalIdentity>;
}

const PROVIDERS = {
  GOOGLE: {
    jwks: 'https://www.googleapis.com/oauth2/v3/certs',
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience: () => env.googleClientIds,
  },
  APPLE: {
    jwks: 'https://appleid.apple.com/auth/keys',
    issuer: ['https://appleid.apple.com'],
    audience: () => env.appleClientIds,
  },
} as const;

export class JwksOAuthVerifier implements OAuthVerifier {
  private readonly sets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

  async verify(provider: 'GOOGLE' | 'APPLE', idToken: string): Promise<ExternalIdentity> {
    const cfg = PROVIDERS[provider];
    const audience = cfg.audience();
    if (!audience.length) throw new AppError('PROVIDER_NOT_CONFIGURED', `${provider} sign-in is not set up on this server.`);
    let jwks = this.sets.get(provider);
    if (!jwks) {
      jwks = createRemoteJWKSet(new URL(cfg.jwks));
      this.sets.set(provider, jwks);
    }
    try {
      const { payload } = await jwtVerify(idToken, jwks, { issuer: [...cfg.issuer], audience });
      const verified = payload.email_verified === true || payload.email_verified === 'true';
      return {
        provider,
        subject: String(payload.sub),
        email: typeof payload.email === 'string' ? payload.email.toLowerCase() : null,
        emailVerified: verified,
        name: typeof payload.name === 'string' ? payload.name : null,
      };
    } catch {
      throw new AppError('INVALID_TOKEN', `The ${provider === 'GOOGLE' ? 'Google' : 'Apple'} sign-in could not be confirmed.`);
    }
  }
}
