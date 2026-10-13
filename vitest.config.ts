import 'dotenv/config';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

// Tests run against a separate database so they never touch real data.
const testDatabaseUrl = new URL(process.env['DATABASE_URL'] ?? 'mysql://root:@localhost:3306/passpoint');
testDatabaseUrl.pathname = '/passpoint_test';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: './tests/globalSetup.ts',
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: testDatabaseUrl.toString(),
      LOGIN_MAX_FAILED_ATTEMPTS: '3',
      REQUIRE_EMAIL_VERIFICATION: 'false',
      MAIL_MODE: 'console',
      UPLOAD_DIR: join(tmpdir(), 'passpoint-test-uploads'),
    },
  },
});
