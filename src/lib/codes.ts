import { randomInt } from 'node:crypto';
import { badRequest } from './errors.js';
import { getSettings } from './settings.js';

// Letters and digits that cannot be mistaken for each other when read aloud
// or typed at a gate (no 0/O, 1/I/L).
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** A random code for a pass or a student card. */
export function generateCode(length = 6): string {
  let code = '';
  for (let i = 0; i < length; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/** Accepts a code however it was typed: lower case, spaces or dashes. */
export function normalizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Checks a pass's time window against the limits the super admin has set.
 * Used for estate visitor codes and school pickup passes alike.
 */
export async function assertWindow(validFrom: Date, validTo: Date, now: Date): Promise<void> {
  const { passMaxDaysAhead, passMaxWindowDays } = await getSettings();
  if (validTo <= validFrom) {
    throw badRequest('INVALID_TIME_WINDOW', 'The end time must be later than the start time.');
  }
  if (validTo <= now) {
    throw badRequest('INVALID_TIME_WINDOW', 'This time window has already passed.');
  }
  if (validFrom.getTime() > now.getTime() + passMaxDaysAhead * DAY_MS) {
    throw badRequest('INVALID_TIME_WINDOW', `A code can be created at most ${passMaxDaysAhead} days ahead.`);
  }
  if (validTo.getTime() - validFrom.getTime() > passMaxWindowDays * DAY_MS) {
    throw badRequest('INVALID_TIME_WINDOW', `A code can be valid for at most ${passMaxWindowDays} day(s).`);
  }
}

/** Today's calendar date on the server, as YYYY-MM-DD. */
export function localDate(at: Date = new Date()): string {
  const month = String(at.getMonth() + 1).padStart(2, '0');
  const day = String(at.getDate()).padStart(2, '0');
  return `${at.getFullYear()}-${month}-${day}`;
}
