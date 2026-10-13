import { waitUntil } from '@vercel/functions';

/**
 * For work that may finish after the reply has gone out (audit entries,
 * push notifications, emails). On Vercel the API is frozen the moment it
 * replies, so the platform is told to keep it alive until this work is
 * done. Anywhere else this changes nothing.
 */
export function inBackground(work: Promise<unknown>): void {
  waitUntil(work.catch(() => undefined));
}
