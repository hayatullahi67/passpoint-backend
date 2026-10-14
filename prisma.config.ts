import 'dotenv/config';
import { defineConfig } from 'prisma/config';

/**
 * Table creation uses the direct address when there is one. Neon pauses an
 * idle database and takes a few seconds to wake it, so the connection is
 * given 30 seconds instead of the default 5.
 */
function migrationUrl(): string | undefined {
  const raw = process.env['DIRECT_URL'] || process.env['DATABASE_URL'];
  if (!raw) {
    if (process.argv.includes('migrate')) {
      console.error(
        'DATABASE_URL and DIRECT_URL are not set, so there is no database to create the tables in.\n' +
          'On Vercel: Project -> Settings -> Environment Variables. Add both, tick Production\n' +
          '(and Preview), save, then Deployments -> ... -> Redeploy.',
      );
    }
    return raw;
  }
  try {
    const url = new URL(raw);
    if (!url.searchParams.has('connect_timeout')) url.searchParams.set('connect_timeout', '30');
    return url.toString();
  } catch {
    return raw;
  }
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: migrationUrl(),
  },
});
