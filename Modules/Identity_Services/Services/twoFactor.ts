import { Secret, TOTP } from 'otpauth';
import { randomBytes } from 'node:crypto';
import { AppError } from '../../../common/errors';
import { decrypt, encrypt, sha256 } from '../../../common/crypto';
import { UserSecurity } from '../Models';

// Two-factor sign-in with an authenticator app (TOTP, RFC 6238) plus ten
// single-use recovery codes. The TOTP secret is encrypted at rest; recovery
// codes are stored only as SHA-256 hashes.

const ISSUER = 'Mangawy';
const RECOVERY_CODES = 10;

const totpFor = (base32: string, label = 'account') => new TOTP({ issuer: ISSUER, label, algorithm: 'SHA1', digits: 6, period: 30, secret: Secret.fromBase32(base32) });
const normalizeRecovery = (code: string) => code.replace(/[\s-]/g, '').toLowerCase();

function newRecoveryCodes() {
  const codes = Array.from({ length: RECOVERY_CODES }, () => {
    const raw = randomBytes(5).toString('hex'); // 10 hex chars
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  return { codes, hashes: codes.map((c) => sha256(normalizeRecovery(c))) };
}

async function securityOf(userId: string) {
  const s = await UserSecurity.findOne({ user_id: userId }).select('+two_factor_secret_encrypted +recovery_codes_hash');
  if (!s) throw new AppError('INTERNAL', 'Security record missing.');
  return s;
}

/** Step 1: a new secret to show as a QR code. Not active until confirmed with a code. */
export async function startTotpSetup(userId: string, label: string) {
  const s = await securityOf(userId);
  if (s.two_factor_enabled) throw new AppError('CONFLICT', 'Two-factor sign-in is already on.');
  const secret = new Secret({ size: 20 });
  s.two_factor_secret_encrypted = encrypt(secret.base32);
  s.two_factor_method = 'TOTP';
  await s.save();
  return { secret: secret.base32, otpauthUrl: totpFor(secret.base32, label).toString() };
}

/** Step 2: confirm a code from the app; turns 2FA on and returns recovery codes (shown once). */
export async function enableTotp(userId: string, code: string) {
  const s = await securityOf(userId);
  if (s.two_factor_enabled) throw new AppError('CONFLICT', 'Two-factor sign-in is already on.');
  if (!s.two_factor_secret_encrypted) throw new AppError('CONFLICT', 'Start two-factor setup first.');
  if (totpFor(decrypt(s.two_factor_secret_encrypted)).validate({ token: code.replace(/\s/g, ''), window: 1 }) === null) {
    throw new AppError('INVALID_TWO_FACTOR_CODE', 'That code is not right. Check the time on your phone and try again.', { field: 'code' });
  }
  const { codes, hashes } = newRecoveryCodes();
  s.two_factor_enabled = true;
  s.recovery_codes_hash = hashes;
  s.last_security_event_at = new Date();
  await s.save();
  return codes;
}

/** True if `code` is a current authenticator code or an unused recovery code (which is then used up). */
export async function checkSecondFactor(userId: string, code: string) {
  const s = await securityOf(userId);
  if (!s.two_factor_enabled || !s.two_factor_secret_encrypted) return true;
  const clean = code.replace(/\s/g, '');
  if (/^\d{6}$/.test(clean)) {
    return totpFor(decrypt(s.two_factor_secret_encrypted)).validate({ token: clean, window: 1 }) !== null;
  }
  const hash = sha256(normalizeRecovery(clean));
  if (!s.recovery_codes_hash.includes(hash)) return false;
  s.recovery_codes_hash = s.recovery_codes_hash.filter((h) => h !== hash);
  s.last_security_event_at = new Date();
  await s.save();
  return true;
}

export async function disableTwoFactor(userId: string, code: string) {
  const s = await securityOf(userId);
  if (!s.two_factor_enabled) throw new AppError('CONFLICT', 'Two-factor sign-in is already off.');
  if (!(await checkSecondFactor(userId, code))) throw new AppError('INVALID_TWO_FACTOR_CODE', 'That code is not right.', { field: 'code' });
  await UserSecurity.updateOne(
    { user_id: userId },
    { $set: { two_factor_enabled: false, two_factor_method: null, two_factor_secret_encrypted: null, recovery_codes_hash: [], last_security_event_at: new Date() } },
  );
}

export async function regenerateRecoveryCodes(userId: string, code: string) {
  const s = await securityOf(userId);
  if (!s.two_factor_enabled) throw new AppError('CONFLICT', 'Turn on two-factor sign-in first.');
  if (!(await checkSecondFactor(userId, code))) throw new AppError('INVALID_TWO_FACTOR_CODE', 'That code is not right.', { field: 'code' });
  const { codes, hashes } = newRecoveryCodes();
  await UserSecurity.updateOne({ user_id: userId }, { $set: { recovery_codes_hash: hashes, last_security_event_at: new Date() } });
  return codes;
}
