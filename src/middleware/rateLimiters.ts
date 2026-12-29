import { rateLimit, type ClientRateLimitInfo, type Options, type Store } from 'express-rate-limit';
import { isTest } from '../config/env.js';
import { inBackground } from '../lib/background.js';
import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';

/**
 * Counts requests in the database instead of in memory. On Vercel many
 * short-lived copies of the API run at once, and a count kept in memory
 * would start from zero in each of them.
 */
export class DatabaseRateLimitStore implements Store {
  localKeys = false;
  private windowMs = 60_000;

  constructor(private readonly name: string) {}

  init(options: Options): void {
    this.windowMs = options.windowMs;
  }

  private id(key: string): string {
    return `${this.name}:${key}`.slice(0, 100);
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const now = Date.now();
    try {
      // One statement, so two requests arriving together are both counted.
      const rows = await prisma.$queryRaw<{ hits: number; resetAt: bigint }[]>`
        INSERT INTO "rate_limits" ("key", "hits", "resetAt")
        VALUES (${this.id(key)}, 1, ${String(now + this.windowMs)}::bigint)
        ON CONFLICT ("key") DO UPDATE SET
          "hits" = CASE WHEN "rate_limits"."resetAt" <= ${String(now)}::bigint THEN 1 ELSE "rate_limits"."hits" + 1 END,
          "resetAt" = CASE WHEN "rate_limits"."resetAt" <= ${String(now)}::bigint THEN EXCLUDED."resetAt" ELSE "rate_limits"."resetAt" END
        RETURNING "hits", "resetAt"`;
      // Now and then, clear out counters whose window has ended.
      if (Math.random() < 0.01) inBackground(prisma.rateLimit.deleteMany({ where: { resetAt: { lt: BigInt(now) } } }));
      const row = rows[0]!;
      return { totalHits: row.hits, resetTime: new Date(Number(row.resetAt)) };
    } catch (error) {
      // If counting fails, let the request through: the route itself needs
      // the same database and will fail on its own if it is really down.
      logger.error({ err: error, limiter: this.name }, 'Rate limit counter failed');
      return { totalHits: 0, resetTime: new Date(now + this.windowMs) };
    }
  }

  async decrement(key: string): Promise<void> {
    await prisma.rateLimit.updateMany({ where: { key: this.id(key), hits: { gt: 0 } }, data: { hits: { decrement: 1 } } });
  }

  async resetKey(key: string): Promise<void> {
    await prisma.rateLimit.deleteMany({ where: { key: this.id(key) } });
  }
}

function limiter(name: string, windowMinutes: number, limit: number, message: string) {
  return rateLimit({
    windowMs: windowMinutes * 60_000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    store: new DatabaseRateLimitStore(name),
    // The automated tests fire many requests from one address.
    skip: () => isTest,
    message: { error: { code: 'RATE_LIMITED', message } },
  });
}

// Mobile networks put many phones behind one shared address (carrier NAT), so
// these limits are per address, not per person: they must leave room for a
// whole estate or school on the same network. Password guessing is stopped
// mainly by the per-account lockout (src/modules/auth/throttle.ts), and codes
// are too long to guess within these numbers.

/** Ceiling for any one address across the whole API. */
export const globalLimiter = limiter('global', 15, 3000, 'Too many requests. Please slow down.');

// Per-address limits on the endpoints attackers hammer. These sit in front of
// the per-account lockout, which stops slow guessing spread across addresses.
export const loginLimiter = limiter('login', 15, 60, 'Too many sign-in attempts. Try again later.');
export const registerLimiter = limiter('register', 60, 40, 'Too many sign-up attempts. Try again later.');
export const refreshLimiter = limiter('refresh', 15, 600, 'Too many requests. Try again later.');
export const accountLimiter = limiter('account', 15, 60, 'Too many attempts. Try again later.');
// Generous enough for busy gates sharing a network, tight enough to make guessing codes pointless.
export const gateLimiter = limiter('gate', 15, 1000, 'Too many gate requests. Try again shortly.');
export const uploadLimiter = limiter('upload', 15, 100, 'Too many uploads. Try again later.');
/** Face vectors are sensitive and expensive to compare; no bulk probing. */
export const biometricLimiter = limiter('biometric', 15, 120, 'Too many face-identification requests. Try again shortly.');
export const directoryLimiter = limiter('directory', 15, 600, 'Too many searches. Try again later.');
