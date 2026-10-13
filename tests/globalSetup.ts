import { execSync } from 'node:child_process';
import 'dotenv/config';

/** Brings the test database schema up to date before any test runs. */
export default function setup() {
  const url = new URL(process.env['DATABASE_URL'] ?? 'mysql://root:@localhost:3306/passpoint');
  url.pathname = '/passpoint_test';
  execSync('npx prisma migrate deploy', {
    stdio: 'pipe',
    env: { ...process.env, DATABASE_URL: url.toString() },
  });
}
