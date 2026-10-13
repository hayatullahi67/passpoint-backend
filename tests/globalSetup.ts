import { execSync } from 'node:child_process';
import { localDatabaseUrl, startLocalDatabase } from '../prisma/local-db.js';

/**
 * Starts the local database if it is not already running, and brings the
 * test database's tables up to date before any test runs.
 */
export default async function setup() {
  const stop = await startLocalDatabase(['passpoint_test']);
  execSync('npx prisma migrate deploy', {
    stdio: 'pipe',
    // Both addresses: prisma.config.ts prefers DIRECT_URL, which .env points at the real database.
    env: { ...process.env, DATABASE_URL: localDatabaseUrl('passpoint_test'), DIRECT_URL: localDatabaseUrl('passpoint_test') },
  });
  return async () => {
    await stop?.();
  };
}
