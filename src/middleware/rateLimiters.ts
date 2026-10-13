import { rateLimit } from 'express-rate-limit';
import { isTest } from '../config/env.js';

function limiter(windowMinutes: number, limit: number, message: string) {
  return rateLimit({
    windowMs: windowMinutes * 60_000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    // The automated tests fire many requests from one address.
    skip: () => isTest,
    message: { error: { code: 'RATE_LIMITED', message } },
  });
}

/** Ceiling for any one address across the whole API. */
export const globalLimiter = limiter(15, 600, 'Too many requests. Please slow down.');

// Per-address limits on the endpoints attackers hammer. These sit in front of
// the per-account lockout, which stops slow guessing spread across addresses.
export const loginLimiter = limiter(15, 20, 'Too many sign-in attempts. Try again later.');
export const registerLimiter = limiter(60, 15, 'Too many sign-up attempts. Try again later.');
export const refreshLimiter = limiter(15, 120, 'Too many requests. Try again later.');
export const accountLimiter = limiter(15, 20, 'Too many attempts. Try again later.');
// Generous enough for a busy gate, tight enough to make guessing codes pointless.
export const gateLimiter = limiter(15, 400, 'Too many gate requests. Try again shortly.');
export const uploadLimiter = limiter(15, 40, 'Too many uploads. Try again later.');
export const directoryLimiter = limiter(15, 200, 'Too many searches. Try again later.');
