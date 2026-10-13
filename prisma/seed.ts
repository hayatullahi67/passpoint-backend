import { env } from '../src/config/env.js';
import { prisma } from '../src/lib/prisma.js';
import { hashPassword, passwordWeakness } from '../src/modules/auth/password.js';

/**
 * Creates (or updates) the platform super admin from the SUPER_ADMIN_*
 * values in .env. Super admins cannot be created through sign-up.
 */
async function main() {
  const email = env.SUPER_ADMIN_EMAIL?.trim().toLowerCase();
  const password = env.SUPER_ADMIN_PASSWORD;
  if (!email || !password) {
    throw new Error('Set SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD in .env before seeding.');
  }

  const weakness = passwordWeakness(password, { email, fullName: env.SUPER_ADMIN_NAME });
  if (weakness) throw new Error(`SUPER_ADMIN_PASSWORD rejected: ${weakness}`);

  const passwordHash = await hashPassword(password);
  const user = await prisma.user.upsert({
    where: { email },
    create: { email, fullName: env.SUPER_ADMIN_NAME, passwordHash, isSuperAdmin: true, emailVerifiedAt: new Date() },
    update: { passwordHash, isSuperAdmin: true, status: 'active', emailVerifiedAt: new Date() },
  });

  console.log(`Super admin ready: ${user.email} (id ${user.id}). Password is the one in .env.`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
