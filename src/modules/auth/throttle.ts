import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { hashToken } from './tokens.js';

const MAX_LOCK_MINUTES = 24 * 60;

function keyFor(identifier: string): string {
  return hashToken(`login:${identifier}`);
}

/**
 * Throws 429 while the identifier is locked. Works on the identifier itself,
 * so the response is the same whether or not an account exists for it.
 */
export async function assertNotLocked(identifier: string): Promise<void> {
  const throttle = await prisma.loginThrottle.findUnique({ where: { identifierHash: keyFor(identifier) } });
  const lockedUntil = throttle?.lockedUntil;
  if (lockedUntil && lockedUntil > new Date()) {
    const retryAfterSeconds = Math.ceil((lockedUntil.getTime() - Date.now()) / 1000);
    throw new AppError(
      429,
      'TOO_MANY_ATTEMPTS',
      `Too many failed attempts. Try again in ${Math.ceil(retryAfterSeconds / 60)} minute(s).`,
      { retryAfterSeconds },
    );
  }
}

/**
 * Counts a failed attempt. Every LOGIN_MAX_FAILED_ATTEMPTS failures in a row
 * locks the identifier, doubling the lock each time (15 min, 30 min, 1 h...).
 * Returns true when this failure triggered a lock.
 */
export async function recordFailedAttempt(identifier: string): Promise<boolean> {
  const identifierHash = keyFor(identifier);
  const throttle = await prisma.loginThrottle.upsert({
    where: { identifierHash },
    create: { identifierHash, failedCount: 1 },
    update: { failedCount: { increment: 1 }, lastFailedAt: new Date() },
  });

  if (throttle.failedCount % env.LOGIN_MAX_FAILED_ATTEMPTS !== 0) return false;

  const lockCount = throttle.failedCount / env.LOGIN_MAX_FAILED_ATTEMPTS;
  const minutes = Math.min(env.LOGIN_LOCK_MINUTES * 2 ** (lockCount - 1), MAX_LOCK_MINUTES);
  await prisma.loginThrottle.update({
    where: { identifierHash },
    data: { lockedUntil: new Date(Date.now() + minutes * 60_000) },
  });
  return true;
}

export async function clearFailedAttempts(identifier: string): Promise<void> {
  await prisma.loginThrottle.deleteMany({ where: { identifierHash: keyFor(identifier) } });
}
