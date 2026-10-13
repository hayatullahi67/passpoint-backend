import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';
import { AppError, badRequest } from '../../lib/errors.js';
import { sendMail } from '../../lib/mailer.js';
import { prisma } from '../../lib/prisma.js';

export type CodePurpose = 'verify_email' | 'reset_password' | 'change_email';

const CODE_TTL_MINUTES = 15;
/** Wrong guesses allowed before a code is dead. */
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_SECONDS = 60;
const MAX_CODES_PER_HOUR = 5;

// With 5 guesses per code and 5 codes an hour, guessing a 6-digit code would
// take years on average; the code is also gone after 15 minutes.

function hashCode(userId: number, purpose: CodePurpose, code: string): string {
  // Keyed, so the stored value is useless to anyone who only has the database.
  return createHmac('sha256', env.PASSWORD_PEPPER).update(`email-code|${userId}|${purpose}|${code}`).digest('hex');
}

function tooSoon(seconds: number): AppError {
  return new AppError(429, 'CODE_RECENTLY_SENT', `A code was just sent. Try again in ${seconds} second(s).`, {
    retryAfterSeconds: seconds,
  });
}

/**
 * Creates a fresh 6-digit code, replacing any earlier one for the same
 * purpose. Throws 429 when asked too often.
 */
export async function issueCode(userId: number, purpose: CodePurpose, newEmail?: string): Promise<string> {
  const now = Date.now();
  const recent = await prisma.emailCode.findMany({
    where: { userId, purpose, createdAt: { gte: new Date(now - 60 * 60 * 1000) } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });

  const last = recent[0];
  if (last) {
    const waited = Math.floor((now - last.createdAt.getTime()) / 1000);
    if (waited < RESEND_COOLDOWN_SECONDS) throw tooSoon(RESEND_COOLDOWN_SECONDS - waited);
  }
  if (recent.length >= MAX_CODES_PER_HOUR) {
    throw new AppError(429, 'TOO_MANY_CODES', 'Too many codes requested. Try again in an hour.', { retryAfterSeconds: 3600 });
  }

  const code = String(randomInt(1_000_000)).padStart(6, '0');
  await prisma.$transaction([
    // Only the newest code works.
    prisma.emailCode.updateMany({ where: { userId, purpose, consumedAt: null }, data: { consumedAt: new Date(now) } }),
    prisma.emailCode.create({
      data: {
        userId,
        purpose,
        codeHash: hashCode(userId, purpose, code),
        newEmail: newEmail ?? null,
        expiresAt: new Date(now + CODE_TTL_MINUTES * 60 * 1000),
      },
    }),
  ]);
  return code;
}

const invalidCode = () => badRequest('INVALID_OR_EXPIRED_CODE', 'That code is incorrect or has expired. Request a new one.');

/**
 * Checks a code and uses it up. A wrong guess is counted, and the code dies
 * after too many. Returns the record (with newEmail for an email change).
 */
export async function consumeCode(userId: number, purpose: CodePurpose, code: string) {
  const record = await prisma.emailCode.findFirst({
    where: { userId, purpose, consumedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
  });
  if (!record) throw invalidCode();

  const expected = Buffer.from(record.codeHash);
  const given = Buffer.from(hashCode(userId, purpose, code));
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    const updated = await prisma.emailCode.update({ where: { id: record.id }, data: { attempts: { increment: 1 } } });
    if (updated.attempts >= MAX_ATTEMPTS) {
      await prisma.emailCode.update({ where: { id: record.id }, data: { consumedAt: new Date() } });
    }
    throw invalidCode();
  }

  // Claimed in one write, so the same code cannot be used twice at once.
  const { count } = await prisma.emailCode.updateMany({
    where: { id: record.id, consumedAt: null, attempts: { lt: MAX_ATTEMPTS } },
    data: { consumedAt: new Date() },
  });
  if (count === 0) throw invalidCode();
  return record;
}

// ---------------------------------------------------------------------------
// The emails themselves
// ---------------------------------------------------------------------------

const hello = (fullName: string) => `Hello ${fullName.trim().split(/\s+/)[0] ?? 'there'},`;
const expiry = `This code expires in ${CODE_TTL_MINUTES} minutes and can be used once.`;

export function sendVerificationEmail(to: string, fullName: string, code: string): Promise<void> {
  return sendMail({
    to,
    subject: `${code} is your PassPoint verification code`,
    heading: 'Confirm your email address',
    greeting: hello(fullName),
    intro: 'Welcome to PassPoint. Enter this code in the app to confirm your email address and finish setting up your account.',
    code,
    note: `${expiry}\n\nIf you did not create a PassPoint account, you can ignore this email.`,
  });
}

export function sendPasswordResetEmail(to: string, fullName: string, code: string): Promise<void> {
  return sendMail({
    to,
    subject: `${code} is your PassPoint password reset code`,
    heading: 'Reset your password',
    greeting: hello(fullName),
    intro: 'We received a request to reset your PassPoint password. Enter this code in the app to choose a new one.',
    code,
    note: `${expiry} Your password stays the same until you use it.\n\nIf you did not ask for this, you can ignore this email.`,
  });
}

export function sendEmailChangeCode(to: string, fullName: string, code: string): Promise<void> {
  return sendMail({
    to,
    subject: `${code} confirms your new PassPoint email`,
    heading: 'Confirm your new email address',
    greeting: hello(fullName),
    intro: 'Enter this code in the app to make this address your new PassPoint sign-in email.',
    code,
    note: `${expiry}\n\nIf you did not ask to change your email, you can ignore this message and nothing will change.`,
  });
}

export function sendEmailChangedNotice(to: string, fullName: string, newEmail: string): Promise<void> {
  return sendMail({
    to,
    subject: 'Your PassPoint sign-in email was changed',
    heading: 'Your sign-in email was changed',
    greeting: hello(fullName),
    intro: `The sign-in email for your PassPoint account was changed to ${newEmail}.\n\nYou will no longer be able to sign in with this address.`,
    note: 'If this was not you, contact PassPoint support straight away.',
  });
}

export function sendPasswordChangedNotice(to: string, fullName: string): Promise<void> {
  return sendMail({
    to,
    subject: 'Your PassPoint password was changed',
    heading: 'Your password was changed',
    greeting: hello(fullName),
    intro: 'The password for your PassPoint account was just changed. You have been signed out on your other devices.',
    note: 'If this was not you, use "Forgot password" in the app to reset it, then contact PassPoint support.',
  });
}
