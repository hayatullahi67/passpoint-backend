import { randomInt } from 'node:crypto';
import { env } from '../config/env.js';
import { badRequest } from './errors.js';
import { getSettings } from './settings.js';

/** How many digits every pass, card and invitation code has. */
export const CODE_LENGTH = 7;

/**
 * A random code for a pass, a student card or an invitation: digits only,
 * so it is easy to read out and quick to type on a phone's number pad.
 * The first digit is never 0, so the code keeps its length if someone
 * stores it as a number (e.g. in a spreadsheet).
 */
export function generateCode(length = CODE_LENGTH): string {
  let code = String(1 + randomInt(9));
  for (let i = 1; i < length; i++) code += String(randomInt(10));
  return code;
}

/**
 * Accepts a code however it was typed: spaces, dashes or lower case.
 * Letters are still allowed, so codes made before codes became digits-only
 * keep working.
 */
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

// The wall clock in the app's time zone (APP_TIMEZONE), whatever clock the server itself runs on.
const wallClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: env.APP_TIMEZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function wallClockParts(at: Date): Record<string, string> {
  return Object.fromEntries(wallClock.formatToParts(at).map((part) => [part.type, part.value]));
}

/** The calendar date in the app's time zone, as YYYY-MM-DD. */
export function localDate(at: Date = new Date()): string {
  const parts = wallClockParts(at);
  return `${parts['year']}-${parts['month']}-${parts['day']}`;
}

/** The moment the current day began in the app's time zone. */
export function startOfLocalDay(at: Date = new Date()): Date {
  const parts = wallClockParts(at);
  const sinceMidnight = (Number(parts['hour']) * 3600 + Number(parts['minute']) * 60 + Number(parts['second'])) * 1000;
  return new Date(Math.floor(at.getTime() / 1000) * 1000 - sinceMidnight);
}

/** The moment a day written as YYYY-MM-DD began in the app's time zone. */
export function startOfLocalDate(date: string): Date {
  // Noon UTC on that date always falls inside the same local day (for zones within 12 hours of GMT).
  return startOfLocalDay(new Date(`${date}T12:00:00Z`));
}
