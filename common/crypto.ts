import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env';

/** URL-safe random token. */
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

/** SHA-256 hex, for high-entropy secrets (refresh tokens, recovery codes). Passwords use Argon2id. */
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** A secret only this server can work out from another one. */
export const deriveSecret = (purpose: string, from: string) => createHmac('sha256', env.jwtSecret).update(`${purpose}:${from}`).digest('base64url');

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

let cachedKey: Buffer | undefined;

/**
 * The AES-256 key: ENCRYPTION_KEY as 32 bytes of base64. A value of any other
 * length (e.g. a pasted key with an extra character) is stretched with
 * SHA-256 instead of failing, with a warning; fix the variable when you can.
 */
function key(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = Buffer.from(env.encryptionKey, 'base64');
  if (raw.length === 32) {
    cachedKey = raw;
  } else {
    console.warn(`[crypto] ENCRYPTION_KEY decodes to ${raw.length} bytes, not 32; deriving a key from it. Generate a new 32-byte key before users turn on 2FA.`);
    cachedKey = createHash('sha256').update(env.encryptionKey, 'utf8').digest();
  }
  return cachedKey;
}

/** AES-256-GCM: "iv.tag.ciphertext", all base64url. */
export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}

export function decrypt(sealed: string): string {
  const [iv, tag, data] = sealed.split('.').map((p) => Buffer.from(p, 'base64url'));
  if (!iv || !tag || !data) throw new Error('Malformed encrypted value');
  const decipher = createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

/** Argon2id via Bun's built-in implementation. */
export const hashPassword = (password: string) => Bun.password.hash(password, { algorithm: 'argon2id' });
export const verifyPassword = (password: string, hash: string) => Bun.password.verify(password, hash);

/** Used when no account matches, so a wrong email costs the same time as a wrong password. */
let dummyHash: Promise<string> | undefined;
export async function burnPasswordCheck(password: string) {
  dummyHash ??= hashPassword('not-a-real-password-just-for-timing');
  await verifyPassword(password, await dummyHash);
}
