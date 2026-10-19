import argon2 from 'argon2';
import { env } from '../../config/env.js';

/**
 * Argon2id with the OWASP Password Storage Cheat Sheet minimum
 * (19 MiB memory, 2 iterations, 1 thread). The pepper is a server-side
 * secret mixed into every hash, so a stolen database alone is not enough
 * to start guessing passwords.
 */
const HASH_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
  secret: Buffer.from(env.PASSWORD_PEPPER, 'utf8'),
} as const;

export const PASSWORD_MAX_LENGTH = 128;

export function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, HASH_OPTIONS);
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password, { secret: HASH_OPTIONS.secret });
  } catch {
    // A malformed stored hash must read as "wrong password", not crash the request.
    return false;
  }
}

/** True when the stored hash was made with weaker settings than the current ones. */
export function passwordNeedsRehash(hash: string): boolean {
  return argon2.needsRehash(hash, HASH_OPTIONS);
}

let dummyHash: Promise<string> | undefined;

/**
 * Spends the same time as a real check when the account does not exist,
 * so response time does not reveal which emails are registered.
 */
export async function verifyAgainstDummy(password: string): Promise<void> {
  dummyHash ??= hashPassword('passpoint-dummy-password-for-timing');
  await verifyPassword(await dummyHash, password);
}

// The most commonly breached passwords of acceptable length. Refusing them
// stops the first guesses any attacker tries.
const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password12', 'password123', 'password1234', 'passw0rd', 'p@ssw0rd', 'p@ssword',
  '12345678', '123456789', '1234567890', '12345678910', '123123123', '11111111', '00000000', '88888888',
  '87654321', '987654321', '1q2w3e4r', '1q2w3e4r5t', '1qaz2wsx', 'qwertyui', 'qwertyuiop', 'qwerty123',
  'qwerty12', 'qwerty1234', 'asdfghjk', 'asdfghjkl', 'zxcvbnm1', 'abcd1234', 'abc12345', 'abcdefgh',
  'a1b2c3d4', 'iloveyou', 'iloveyou1', 'iloveyou2', 'sunshine', 'princess', 'football', 'baseball',
  'superman', 'starwars', 'trustno1', 'welcome1', 'welcome123', 'letmein1', 'letmein123', 'admin123',
  'admin1234', 'administrator', 'changeme', 'changeme1', 'computer', 'internet', 'whatever', 'michelle',
  'jennifer', 'liverpool', 'chelsea1', 'arsenal1', 'manchester', 'nigeria1', 'nigeria123', 'blessing',
  'godisgood', 'jesus123', 'passpoint', 'passpoint1', 'passpoint123', 'hentory', 'hentory1', 'hentory123', 'test1234', 'testtest', 'secret123',
]);

/**
 * Returns a reason the password is unacceptable, or null when it is fine.
 * Follows NIST/OWASP guidance: length matters, forced symbols do not.
 */
export function passwordWeakness(password: string, personal: { email?: string; fullName?: string } = {}): string | null {
  if (password.length < env.PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${env.PASSWORD_MIN_LENGTH} characters.`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `Password must be at most ${PASSWORD_MAX_LENGTH} characters.`;
  }

  const lowered = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lowered)) {
    return 'This password is too common. Choose one that is harder to guess.';
  }
  if (new Set(lowered).size < 4) {
    return 'Password is too repetitive. Use a wider mix of characters.';
  }

  const emailName = personal.email?.split('@')[0]?.toLowerCase();
  const fullName = personal.fullName?.toLowerCase().replace(/\s+/g, '');
  if (lowered === personal.email?.toLowerCase() || lowered === emailName || lowered === fullName) {
    return 'Password must not be your name or email address.';
  }

  return null;
}
