import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { Client } from 'pg';

/**
 * A PostgreSQL that lives inside this project, so nothing has to be
 * installed on the computer. Its data is kept in the .pgdata folder.
 *
 *   npm run db:local     start it and leave it running (for npm run dev)
 */
export const LOCAL_DB = {
  port: 5433,
  user: 'postgres',
  password: 'postgres',
  dataDir: resolve('.pgdata'),
};

export function localDatabaseUrl(database: string): string {
  return `postgresql://${LOCAL_DB.user}:${LOCAL_DB.password}@localhost:${LOCAL_DB.port}/${database}`;
}

/**
 * Shuts the server down properly. On Windows, simply ending its main
 * process leaves helper processes behind that keep the port busy, so the
 * database's own shutdown tool is used there.
 */
async function stopServer(server: EmbeddedPostgres): Promise<void> {
  const pgCtl = resolve('node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe');
  if (process.platform === 'win32' && existsSync(pgCtl)) {
    try {
      execFileSync(pgCtl, ['stop', '-D', LOCAL_DB.dataDir, '-m', 'fast', '-w'], { stdio: 'ignore' });
      // Tell the library the server is gone, so it does not wait for it again when Node exits.
      (server as unknown as { process?: unknown }).process = undefined;
      return;
    } catch {
      // Fall through to the ordinary stop.
    }
  }
  await server.stop();
}

function isListening(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('error', () => done(false));
  });
}

/**
 * Starts the local database unless it is already running, and makes sure
 * the named databases exist. Returns a function that stops it again, or
 * null when it was already running and should be left alone.
 */
export async function startLocalDatabase(databases: string[]): Promise<(() => Promise<void>) | null> {
  const alreadyRunning = await isListening(LOCAL_DB.port);
  const server = new EmbeddedPostgres({
    databaseDir: LOCAL_DB.dataDir,
    user: LOCAL_DB.user,
    password: LOCAL_DB.password,
    port: LOCAL_DB.port,
    persistent: true,
    onLog: () => undefined,
  });

  if (!alreadyRunning) {
    if (!existsSync(resolve(LOCAL_DB.dataDir, 'PG_VERSION'))) await server.initialise();
    await server.start();
  }

  const admin = new Client({ connectionString: localDatabaseUrl('postgres') });
  await admin.connect();
  try {
    for (const database of databases) {
      const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
      // The names are fixed in this project, never typed by a user.
      if (found.rowCount === 0) await admin.query(`CREATE DATABASE "${database}"`);
    }
  } finally {
    await admin.end();
  }

  return alreadyRunning ? null : () => stopServer(server);
}

const runDirectly = process.argv[1]?.replace(/\\/g, '/').endsWith('prisma/local-db.ts');
if (runDirectly) {
  const stop = await startLocalDatabase(['passpoint', 'passpoint_test']);
  if (!stop) {
    console.log(`The local database is already running on port ${LOCAL_DB.port}.`);
    process.exit(0);
  }
  console.log(`Local PostgreSQL is running on port ${LOCAL_DB.port}. Leave this window open; press Ctrl+C to stop it.`);
  const shutdown = () => {
    void stop().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
