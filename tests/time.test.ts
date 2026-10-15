import { describe, expect, it } from 'vitest';
import { localDate, startOfLocalDate, startOfLocalDay } from '../src/lib/codes.js';

// The app's time zone is Africa/Lagos (one hour ahead of GMT) unless
// APP_TIMEZONE says otherwise. These hold whatever clock the server runs on.
describe('what counts as "today"', () => {
  it('uses the Nigerian date, not the server date, just after midnight', () => {
    // 00:30 on the 14th in Lagos is still 23:30 on the 13th in GMT.
    expect(localDate(new Date('2026-10-13T23:30:00Z'))).toBe('2026-10-14');
    expect(localDate(new Date('2026-10-13T22:59:59Z'))).toBe('2026-10-13');
    expect(localDate(new Date('2026-12-31T23:00:00Z'))).toBe('2027-01-01');
  });

  it('starts the day at Nigerian midnight', () => {
    expect(startOfLocalDay(new Date('2026-10-13T23:30:00Z')).toISOString()).toBe('2026-10-13T23:00:00.000Z');
    expect(startOfLocalDay(new Date('2026-10-13T12:00:00.500Z')).toISOString()).toBe('2026-10-12T23:00:00.000Z');
    expect(startOfLocalDay(new Date('2026-10-13T23:00:00Z')).toISOString()).toBe('2026-10-13T23:00:00.000Z');
  });

  it('a day written as a date starts at Nigerian midnight', () => {
    expect(startOfLocalDate('2026-10-14').toISOString()).toBe('2026-10-13T23:00:00.000Z');
    expect(startOfLocalDate('2027-01-01').toISOString()).toBe('2026-12-31T23:00:00.000Z');
  });
});
