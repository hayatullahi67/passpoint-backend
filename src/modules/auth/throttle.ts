import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { hashToken } from './tokens.js';

const MAX_LOCK_MINUTES = 24 * 60;
// Failures from every address together lock the account at this many times
// the per-address limit. High enough that one stranger cannot reach it
// before locking only themselves out; low enough to stop a spread-out attack.
const EVERYWHERE_FACTOR = 4;

/** Stands in for the address when the current password is re-typed inside a signed-in session. */
export const PASSWORD_CONFIRMATION = 'password-confirmation';

/** Counts failures for the identifier from every address together. */
function everywhereKey(identifier: string): string {
  return hashToken(`login:${identifier}`);
}

/** Counts failures for the identifier from one address. */
function originKey(identifier: string, origin: string | null): string {
  return hashToken(`login:${identifier}|${origin ?? 'unknown'}`);
}

/**
 * Throws 429 while the identifier is locked for this address (or for
 * everyone). Works on the identifier itself, so the response is the same
 * whether or not an account exists for it.
 *
 * Failures are counted per address, so a stranger guessing someone's
 * password locks out only the stranger, not the account's owner.
 */
export async function assertNotLocked(identifier: string, origin: string | null): Promise<void> {
  const throttles = await prisma.loginThrottle.findMany({
    where: { identifierHash: { in: [originKey(identifier, origin), everywhereKey(identifier)] } },
    select: { lockedUntil: true },
  });
  const lockedUntil = Math.max(0, ...throttles.map((throttle) => throttle.lockedUntil?.getTime() ?? 0));
  if (lockedUntil > Date.now()) {
    const retryAfterSeconds = Math.ceil((lockedUntil - Date.now()) / 1000);
    throw new AppError(
      429,
      'TOO_MANY_ATTEMPTS',
      `Too many failed attempts. Try again in ${Math.ceil(retryAfterSeconds / 60)} minute(s).`,
      { retryAfterSeconds },
    );
  }
}

/** Adds one failure to a counter. Every `limit` failures lock it, doubling the lock each time. */
async function count(identifierHash: string, groupHash: string | null, limit: number): Promise<boolean> {
  const throttle = await prisma.loginThrottle.upsert({
    where: { identifierHash },
    create: { identifierHash, groupHash, failedCount: 1 },
    update: { failedCount: { increment: 1 }, lastFailedAt: new Date() },
  });

  if (throttle.failedCount % limit !== 0) return false;

  const lockCount = throttle.failedCount / limit;
  const minutes = Math.min(env.LOGIN_LOCK_MINUTES * 2 ** (lockCount - 1), MAX_LOCK_MINUTES);
  await prisma.loginThrottle.update({
    where: { identifierHash },
    data: { lockedUntil: new Date(Date.now() + minutes * 60_000) },
  });
  return true;
}

/**
 * Counts a failed attempt. Every LOGIN_MAX_FAILED_ATTEMPTS failures in a row
 * from one address lock the identifier for that address, doubling the lock
 * each time (15 min, 30 min, 1 h...). Four times as many from all addresses
 * together lock it for everyone. Returns true when this failure triggered a lock.
 */
export async function recordFailedAttempt(identifier: string, origin: string | null): Promise<boolean> {
  const everywhere = everywhereKey(identifier);
  const lockedHere = await count(originKey(identifier, origin), everywhere, env.LOGIN_MAX_FAILED_ATTEMPTS);
  const lockedEverywhere = await count(everywhere, null, env.LOGIN_MAX_FAILED_ATTEMPTS * EVERYWHERE_FACTOR);
  return lockedHere || lockedEverywhere;
}

/**
 * Forgets failed attempts after a success. With an address, only that
 * address's count and the shared count are cleared; without one (a password
 * reset), every count for the identifier is.
 */
export async function clearFailedAttempts(identifier: string, origin?: string | null): Promise<void> {
  const everywhere = everywhereKey(identifier);
  await prisma.loginThrottle.deleteMany({
    where:
      origin === undefined
        ? { OR: [{ identifierHash: everywhere }, { groupHash: everywhere }] }
        : { identifierHash: { in: [everywhere, originKey(identifier, origin)] } },
  });
}
