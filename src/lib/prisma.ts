import { PrismaPg } from '@prisma/adapter-pg';
import { env } from '../config/env.js';
import { PrismaClient } from '../generated/prisma/client.js';

// A small pool: on Vercel many copies of the API run at once, and they all
// share the database's connection limit.
const adapter = new PrismaPg({ connectionString: env.DATABASE_URL, max: 5 });

export const prisma = new PrismaClient({ adapter });

/** True when a write failed because it would duplicate a unique value. */
export function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}
