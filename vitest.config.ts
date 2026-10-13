import 'dotenv/config';
import { defineConfig } from 'vitest/config';

// Tests always run against the local test database (see prisma/local-db.ts),
// never real data.
const testDatabaseUrl = 'postgresql://postgres:postgres@localhost:5433/passpoint_test';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: './tests/globalSetup.ts',
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: testDatabaseUrl,
      LOGIN_MAX_FAILED_ATTEMPTS: '3',
      REQUIRE_EMAIL_VERIFICATION: 'false',
      MAIL_MODE: 'console',
    },
  },
});
